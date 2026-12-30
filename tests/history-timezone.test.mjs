import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { transformFileSync } = require('@babel/core');

// Keep TZ changes out of the shared runner, including with --test-isolation=none.
function test(name, body, zone = 'UTC') {
  if (process.argv[2] === '--zone-case') {
    if (process.argv[3] === name) nodeTest(name, async t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2024-02-29T04:00Z') });
      try { await body(t); }
      catch (error) { writeSync(1, error.stack); throw error; }
      writeSync(1, 'passed: ' + name);
    });
    return;
  }
  nodeTest(name, () => {
    const child = spawnSync(process.execPath, [import.meta.filename, '--zone-case', name], {
      stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', env: { TMPDIR: tmpdir(), TZ: zone },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stdout);
    assert.ok(child.stdout.includes('passed: ' + name), child.stdout);
  });
}

// Run the actual TSX entry points without loading a native renderer or database.
function source(path) {
  const { code } = transformFileSync(fileURLToPath(new URL('../src/' + path, import.meta.url)), {
    babelrc: false, configFile: false,
    plugins: [
      [require('@babel/plugin-transform-typescript'), { isTSX: path.endsWith('.tsx') }],
      [require('@babel/plugin-transform-react-jsx'), { runtime: 'automatic' }],
      require('@babel/plugin-transform-modules-commonjs'),
    ],
  });
  const run = new Function('require', 'exports', code);
  return (imports = {}) => {
    const exports = {};
    run(id => {
      assert.ok(Object.hasOwn(imports, id), 'Missing test dependency ' + id);
      return imports[id];
    }, exports);
    return exports;
  };
}

const types = source('lib/types.ts')();
const progress = source('lib/training-progress.ts')({ './types': types });
const comparison = source('lib/training-comparison.ts')({ './types': types, './training-progress': progress });
const schedule = source('lib/training-schedule.ts')({ './training-progress': progress, './types': types });
const modules = {
  '@/lib/types': types, '@/lib/training-progress': progress,
  '@/lib/training-schedule': schedule,
  '@/lib/units': source('lib/units.ts')(),
  '@/lib/history-search': source('lib/history-search.ts')({ './types': types }),
  '@/lib/weekly-muscle-review': source('lib/weekly-muscle-review.ts')({ './types': types, './training-progress': progress }),
};
const trainingDate = source('lib/use-training-date.ts');
const history = source('app/(tabs)/history.tsx');
const weekly = source('ui/weekly-muscle-review.tsx');

// Preserve hook slots between renders. A fresh mount on each timezone would hide stale memos.
function hooks(t) {
  const slots = [];
  let cursor = 0;
  function useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
    return [slots[i], value => { slots[i] = value; }];
  }
  function memoSlot(build, deps) {
    const i = cursor++;
    const old = slots[i];
    if (!old || deps.length !== old.deps.length || deps.some((dep, j) => !Object.is(dep, old.deps[j]))) {
      slots[i] = { deps, value: build() };
    }
    return slots[i].value;
  }
  const effects = [];
  const useEffect = (setup, deps) => memoSlot(() => effects.push(setup), deps);
  function render(component, props) {
    cursor = 0;
    component(props);
    for (const setup of effects.splice(0)) {
      const cleanup = setup();
      if (cleanup) t.after(cleanup);
    }
  }
  const useRef = initial => useState(() => ({ current: initial }))[0];
  return { useState, useRef, useMemo: memoSlot, useEffect, render };
}

const exercises = [{ id: 'press', name: '推', muscle: '胸' }, { id: 'pull', name: '拉', muscle: '背' }];
const workout = (id, startedAt) => ({
  id, name: id, planId: null, note: '', startedAt, endedAt: new Date(Date.parse(startedAt) + 60000).toISOString(),
});
const set = (workoutId, exerciseId, setNumber = 1) => ({
  id: [workoutId, exerciseId, setNumber].join('-'), workoutId, exerciseId, setNumber, sortOrder: 0,
  completed: 1, kind: 'working', unit: 'reps', reps: 8, weight: 10,
});
function sample() {
  return {
    workouts: [workout('second', '2024-02-29T01:00Z'), workout('first', '2024-02-25T16:10Z')],
    sets: [set('first', 'press'), { ...set('second', 'pull'), weight: 30 }],
  };
}

function mount(t, data = sample(), screen = 'history', entries = [{ day: '2024-02-26', planId: 'P' }], active = {}) {
  const library = { ready: true, preferences: { weightUnit: 'kg' }, exercises,
    plans: [{ id: 'P', name: '计划 P' }], schedule: entries, planItems: [], favoritePlanIds: [] };
  const files = [];
  const page = hooks(t);
  const report = hooks(t);
  let change;
  const AppState = { addEventListener(event, callback) {
    assert.equal(event, 'change');
    change = callback;
    return { remove() { change = undefined; } };
  } };
  let nodes = {};
  function jsx(type, props) {
    (nodes[typeof type === 'function' ? type.name : type] ??= []).push(props);
    return { type, props };
  }
  const components = { Segmented: 'Segmented', Metric: 'Metric', ProgressTrack: 'ProgressTrack', Txt: 'Txt',
    Field: 'Field', Button: 'Button', IconButton: 'IconButton', ListRow: 'ListRow', Tag: 'Tag' };
  const theme = { makeStyles: () => () => ({}), useTheme: () => ({ c: {} }), space: {} };
  const imports = {
    ...modules, react: page, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': { AppState, FlatList: 'FlatList', Pressable: 'Pressable', Text: 'Text' },
    'expo-router': { useLocalSearchParams: () => ({}) }, '@expo/vector-icons': {},
    '@/lib/data': { useHistory: () => data, useLibrary: () => library,
      useActions: () => ({}), useActiveWorkout: () => active, useWellness: () => ({ foodEntries: [] }) },
    '@/ui/components': components, '@/ui/theme': theme, '@/ui/set-display': { toDisplayWeight: kg => kg },
    '@/ui/training-progress-calendar': { TrainingCalendar: 'TrainingCalendar' },
    '@/ui/weekly-training-goal': { WeeklyTrainingGoal: 'WeeklyTrainingGoal' },
    '@/ui/training-progress-chart': {}, '@/ui/training-progress-exercise': { ExerciseProgressView: 'ExerciseProgressView' },
  };
  const { WeeklyMuscleReview } = weekly({ ...imports, react: report, './components': components, './theme': theme });
  imports['@/lib/use-training-date'] = trainingDate(imports);
  const screens = {
    history: () => history({ ...imports, '@/ui/weekly-muscle-review': { WeeklyMuscleReview } }).default,
    compare: () => source('app/compare-sessions.tsx')({ ...imports, '@/lib/training-comparison': comparison,
      'expo-router': { useLocalSearchParams: () => ({ id: data.currentId }) },
    }).default,
    home: () => source('app/(tabs)/index.tsx')({ ...imports, '@/lib/use-now': {}, '@/lib/workout-timer': { useWorkoutTimer: () => ({}) },
      '@/lib/nutrition': source('lib/nutrition.ts')(), '@/lib/plan-library': source('lib/plan-library.ts')() }).default,
    schedule: () => {
      const { default: Schedule } = source('app/training-schedule.tsx')({ ...imports, 'react-native-safe-area-context': {} });
      const { type: Content, props } = Schedule();
      return () => Content(props);
    },
    program: () => source('app/program-progress.tsx')({ ...imports,
      '@/lib/program-calendar': source('lib/program-calendar.ts')({
        './training-progress': progress, './training-schedule': schedule,
        './plan-templates': { trainingPrograms: [{ id: 'template', days: [{ id: 'P' }] }], templatePlanId: (_, id) => id },
      }) }).default,
    csv: () => source('app/workout-export.tsx')({ ...imports,
      '@/lib/save-text-file': { saveTextFile: async text => files.push(text) },
      '@/lib/workout-csv': source('lib/workout-csv.ts')({ './training-progress': progress, './training-schedule': schedule, './types': types }),
    }).default,
  };
  const Screen = screens[screen]();
  function render() {
    nodes = {};
    page.render(Screen);
    if (nodes.WeeklyMuscleReview) report.render(WeeklyMuscleReview, nodes.WeeklyMuscleReview[0]);
    return nodes;
  }
  render(); // Flush useTrainingDate's mount effect before interacting.
  return {
    render, files,
    resume(zone) {
      change('background');
      process.env.TZ = zone;
      change('active');
      return render();
    },
  };
}

test('mounted progress moves Sunday into Monday even when today is Feb 29 in both zones', t => {
  const page = mount(t);
  const utc = page.render();
  assert.deepEqual(utc.FlatList[0].data.map(s => s.day), ['2024-02-29', '2024-02-25']);
  assert.equal(utc.WeeklyTrainingGoal[0].weeks[0].count, 1);
  const hk = page.resume('Asia/Hong_Kong');
  const calendar = hk.TrainingCalendar[0];
  assert.deepEqual({
    sessions: hk.FlatList[0].data.map(s => s.day),
    weeks: hk.WeeklyTrainingGoal[0].weeks.map(w => w.count),
    calendar: calendar.days.filter(d => d.count).map(d => d.key),
  }, {
    sessions: ['2024-02-29', '2024-02-26'],
    weeks: [2, 0, 0, 0],
    calendar: ['2024-02-26', '2024-02-29'],
  });
  calendar.onSelect(calendar.days.find(d => d.key === '2024-02-26'));
  assert.deepEqual(page.render().FlatList[0].data.map(s => s.workout.id), ['first']);
  hk.Segmented.find(s => s.value === 'calendar').onChange('exercise');
  assert.equal(page.render().ExerciseProgressView[0].progressByExercise.get('press').points[0].day, '2024-02-26');
});

test('the same offset today can still mean a different local day for a summer session', t => {
  const page = mount(t, {
    workouts: [workout('summer', '2023-07-02T23:30Z')],
    sets: [set('summer', 'press')],
  });
  page.render().Segmented.find(s => s.value === 'month').onChange('all');
  assert.equal(page.render().FlatList[0].data[0].day, '2023-07-02');
  const london = page.resume('Europe/London');
  assert.equal(new Date().getTimezoneOffset(), 0);
  assert.equal(london.FlatList[0].data[0].day, '2023-07-03');
});

function openReport(page) {
  page.render().Segmented.find(s => s.value === 'calendar').onChange('muscle');
  return page.render();
}

function distribution(screen) {
  const shares = {};
  for (const { accessibilityLabel, children } of screen.Pressable) {
    const muscle = accessibilityLabel.split('，')[0];
    const track = children.find(child => child.type === 'ProgressTrack');
    const caption = children.find(child => child.type === 'Txt').props.children.join('');
    shares[muscle] = [track.props.value, caption.match(/本期占 (\S+)/)?.[1]];
  }
  return { counts: screen.Metric.map(m => m.value), shares };
}

test('mounted muscle report uses both working sets after resume and reverses on return to UTC', t => {
  const page = mount(t);
  const utc = openReport(page);
  const before = utc.WeeklyMuscleReview[0].today;
  assert.equal(before.getTimezoneOffset(), 0);
  const utcReport = { counts: ['1', '0'], shares: { 背: [1, '100%'] } };
  assert.deepEqual(distribution(utc), utcReport);
  const hk = page.resume('Asia/Hong_Kong');
  const after = hk.WeeklyMuscleReview[0].today;
  assert.notEqual(before, after);
  assert.equal(+before, +after);
  assert.equal(after.getTimezoneOffset(), -480);
  assert.equal(after.getDate(), 29);
  assert.ok(hk.Txt.some(p => Array.isArray(p.children) && p.children.join('') === '2024-02-26 至 02-29'));
  assert.deepEqual(distribution(hk), { counts: ['2', '0'], shares: { 胸: [0.5, '50%'], 背: [0.5, '50%'] } });
  assert.deepEqual(distribution(page.resume('UTC')), utcReport);
});

test('only current working sets enter the denominator, including multiple sets on one day', t => {
  const data = sample();
  data.workouts.unshift(workout('tomorrow', '2024-02-29T16:10Z'));
  data.workouts.push(workout('previous', '2024-02-20T01:00Z'));
  data.sets.push(
    set('previous', 'pull'), set('tomorrow', 'pull'), set('first', 'press', 2),
    { ...set('first', 'pull'), kind: 'warmup' }, { ...set('second', 'pull', 2), completed: 0 },
  );
  const page = mount(t, data);
  openReport(page);
  const hk = page.resume('Asia/Hong_Kong');
  assert.deepEqual(distribution(hk), { counts: ['3', '1'], shares: { 胸: [2 / 3, '67%'], 背: [1 / 3, '33%'] } });
  t.mock.timers.tick((12 * 60 + 15) * 60000); // Mar 1, 00:15 in Hong Kong, still Feb 29 in UTC.
  assert.deepEqual(distribution(page.render()), { counts: ['4', '1'], shares: { 胸: [0.5, '50%'], 背: [0.5, '50%'] } });
});

test('a comparison-only row contributes no sets to an empty or newly populated week', t => {
  const page = mount(t, {
    workouts: [workout('edge', '2024-02-25T16:10Z'), workout('prior', '2024-02-20T01:00Z')],
    sets: [set('edge', 'press'), set('prior', 'pull')],
  });
  const empty = { counts: ['0', '1'], shares: { 背: [0, undefined] } };
  assert.deepEqual(distribution(openReport(page)), empty);
  assert.deepEqual(distribution(page.resume('Asia/Hong_Kong')), {
    counts: ['1', '1'], shares: { 胸: [1, '100%'], 背: [0, '0%'] },
  });
  assert.deepEqual(distribution(page.resume('UTC')), empty);
});

function overnight() {
  return {
    workouts: [{ ...workout('W', '2024-02-25T15:55:00Z'), endedAt: '2024-02-25T16:05:00Z', planId: 'P' }],
    sets: [set('W', 'press')],
  };
}

for (const screen of ['home', 'schedule', 'program']) {
  test(`${screen} follows the local start week on resume with unchanged data and Monday`, t => {
    t.mock.timers.setTime(Date.parse('2024-02-26T12:00Z'));
    const data = overnight();
    const page = mount(t, data, screen);
    const status = view => {
      if (screen === 'program') return view.Txt.find(p => p.variant === 'number').children.join('');
      if (screen === 'schedule') return view.Text.find(p => ['待训练', '已完成'].includes(p.children))?.children;
      return [view.Metric.find(m => m.label === '本周训练').value, view.WeeklyTrainingGoal[0].weeks[0].count,
        view.Button.some(b => b.label === '开始训练') ? '待训练' : view.Tag?.[0].label];
    };
    for (const [zone, count] of [['Asia/Hong_Kong', 0], ['Asia/Tokyo', 1], ['Asia/Hong_Kong', 0]]) {
      const actual = status(page.resume(zone));
      const label = count ? '已完成' : '待训练';
      assert.deepEqual(actual, status(mount(t, data, screen).render()), zone);
      assert.deepEqual(actual, screen === 'home' ? [String(count), count, label] :
        screen === 'program' ? `已完成 ${count} / 1 次` : label);
    }
  });
}

test('month end: a mounted program changes its next day on resume even when the completion count stays at one', t => {
  t.mock.timers.setTime(Date.parse('2027-02-01T04:00:00Z'));
  const data = {
    workouts: [{ ...workout('W', '2027-01-31T15:30:00Z'), planId: 'P' }],
    sets: [set('W', 'press')],
  };
  const entries = ['2027-01-31', '2027-02-01', '2027-02-07', '2027-02-08'].map(day => ({ day, planId: 'P' }));
  const open = () => mount(t, data, 'program', entries);
  const page = open();
  const next = view => view.Txt.find(p => p.children?.[0] === '下一次 · ')?.children.join('');
  for (const [zone, day] of [['Asia/Hong_Kong', '2027-02-01'], ['Asia/Tokyo', '2027-02-07'], ['Asia/Hong_Kong', '2027-02-01']]) {
    const view = page.resume(zone);
    assert.equal(view.Txt.find(p => p.variant === 'number').children.join(''), '已完成 1 / 4 次');
    assert.equal(next(view), `下一次 · ${day} · 计划 P`, zone);
    assert.equal(next(view), next(open().render()), zone);
  }
});

test('CSV preview and saved rows move to the next week without changing the original filter', async t => {
  const page = mount(t, overnight(), 'csv');
  function select(start, end) {
    const fields = page.render().Field;
    fields[0].onChangeText(start);
    fields[1].onChangeText(end);
    return page.render();
  }
  page.resume('Asia/Hong_Kong');
  const hk = select('2024-02-19', '2024-02-25');
  assert.match(hk.ListRow[0].subtitle, /^2024-02-25 /);
  const previous = page.resume('Asia/Tokyo');
  assert.equal(previous.Txt.find(p => p.variant === 'title3').children.join(''), '0 场训练 · 0 行明细');
  assert.equal(previous.Button[0].disabled, true);
  await previous.Button[0].onPress();
  assert.deepEqual(page.files, []);
  const current = select('2024-02-26', '2024-03-03');
  assert.equal(current.Button[0].disabled, false);
  assert.match(current.ListRow[0].subtitle, /^2024-02-26 /);
  await current.Button[0].onPress();
  assert.equal(page.files.length, 1);
  assert.deepEqual(page.files[0].trim().split('\r\n').slice(1), ['1,"2024-02-26","00:55","W","推",1,"正式组",10,8,"",""']);
  assert.equal(page.resume('Asia/Hong_Kong').Button[0].disabled, true);
});

test('a selected Sunday keeps the same calendar week, summary and list on resume', t => {
  const page = mount(t, overnight());
  page.resume('America/Los_Angeles').Segmented.find(s => s.value === 'month').onChange('week');
  page.render().TrainingCalendar[0].onMove(-1);
  const week = page.render().TrainingCalendar[0];
  week.onSelect(week.days.find(d => d.key === '2024-02-25'));
  const check = view => {
    const calendar = view.TrainingCalendar[0];
    assert.deepEqual([calendar.days[0].key, calendar.days.at(-1).key, calendar.selectedDay],
      ['2024-02-19', '2024-02-25', '2024-02-25']);
    assert.equal(calendar.label, week.label);
    assert.equal(view.PeriodSummary[0].title, '2月25日汇总');
    assert.deepEqual(view.FlatList[0].data.map(s => [s.workout.id, s.day]), [['W', '2024-02-25']]);
  };
  check(page.render());
  check(page.resume('Asia/Hong_Kong'));
});

test('the selected Monday in the schedule stays on the same date after travelling west', t => {
  const page = mount(t, overnight(), 'schedule');
  const hk = page.resume('Asia/Hong_Kong');
  const monday = view => view.Pressable.find(p => p.accessibilityLabel?.startsWith('2024年2月26日，'));
  monday(hk).onPress();
  assert.ok(monday(page.render()).accessibilityState.selected);
  assert.ok(monday(page.resume('America/Los_Angeles'))?.accessibilityState.selected);
});

test('a manually opened muscle report stays on its selected week after travelling west', t => {
  const page = mount(t, overnight());
  page.resume('Asia/Hong_Kong');
  const previous = openReport(page).IconButton.find(p => p.label === '上一周周报');
  assert.equal(previous.disabled, false);
  previous.onPress();
  const check = view => {
    assert.ok(view.Txt.some(p => Array.isArray(p.children) && p.children.join('') === '2024-02-19 至 02-25'));
    assert.deepEqual(view.Metric.map(m => m.value), ['1', '0']);
  };
  check(page.render());
  check(page.resume('America/Los_Angeles'));
});

async function sqlite(t) {
  const { DatabaseSync } = await import('node:sqlite');
  const { loadSource } = await import('../scripts/qa/load-source.mjs');
  const library = name => loadSource(fileURLToPath(new URL('../src/lib/' + name + '.ts', import.meta.url)));
  async function open() {
    const sql = new DatabaseSync(':memory:');
    t.after(() => sql.close());
    const db = {
      execAsync: async query => sql.exec(query),
      runAsync: async (query, ...args) => sql.prepare(query).run(...args),
      getFirstAsync: async (query, ...args) => sql.prepare(query).get(...args) ?? null,
      getAllAsync: async (query, ...args) => sql.prepare(query).all(...args),
      withTransactionAsync: task => db.withExclusiveTransactionAsync(task),
      async withExclusiveTransactionAsync(task) {
        sql.exec('BEGIN');
        try { await task(db); sql.exec('COMMIT'); }
        catch (error) { sql.exec('ROLLBACK'); throw error; }
      },
    };
    await library('database').migrate(db);
    return db;
  }
  return { library, open };
}

test('Hong Kong: editing an overnight repeat adds formal work without moving either local training day', async t => {
  t.mock.timers.setTime(Date.parse('2024-02-25T23:55:00+08:00'));
  const { library, open } = await sqlite(t);
  const db = await open();
  const storage = library('workout-storage');
  const { exportBackup, importBackup, parseBackup } = library('backup');
  const { trainingReview } = library('training-review');
  // Both starts are written as Sunday, but the +09 session was Saturday at 23:15 here.
  const prior = { ...workout('W', '2024-02-25T00:15:00+09:00'), endedAt: '2024-02-25T00:45:00+09:00', planId: 'P' };
  const seed = await exportBackup(db);
  seed.tables.exercises.push({ ...exercises[0], equipment: '杠铃', isCustom: 1 });
  seed.tables.plans.push({ id: 'P', name: '计划 P', note: '', createdAt: '2024-02-24' });
  seed.schedule.push({ day: '2024-02-26', planId: 'P' });
  seed.tables.workouts.push(prior);
  seed.tables.workout_sets.push({ ...set('W', 'press'), kind: 'warmup' }, set('W', 'press', 2));
  await importBackup(db, seed);

  const id = await storage.repeatWorkoutFromHistory(db, prior.id);
  const warm = await db.getFirstAsync("SELECT id FROM workout_sets WHERE workoutId = ? AND kind = 'warmup'", id);
  await storage.updateWorkoutSet(db, warm.id, { completed: 1 });
  t.mock.timers.tick(600_000);
  await storage.finishActiveWorkout(db, id, '跨日完成');
  const before = (await exportBackup(db)).tables;
  assert.equal(before.workouts.find(w => w.id === id).note, '跨日完成');
  const data = { workouts: before.workouts, sets: before.workout_sets };
  const history = mount(t, data);
  const csv = mount(t, data, 'csv');
  assert.equal(history.render().WeeklyTrainingGoal[0].weeks[1].count, 2);
  assert.equal(trainingReview(data.workouts, data.sets, new Date(), 'recent').activeDays, 1);
  assert.equal(csv.render().ListRow.length, 1);

  t.mock.timers.tick(120_000);
  await storage.editFinishedWorkout(db, id, {
    name: 'W', note: '补勾正式组',
    sets: data.sets.filter(s => s.workoutId === id).map(s => ({ ...s, completed: 1 })),
  });
  t.mock.timers.tick(180_000);
  const { tables, exportedAt, schedule } = parseBackup(JSON.stringify(await exportBackup(db)));
  assert.equal(exportedAt, '2024-02-25T16:10:00.000Z');
  assert.deepEqual(tables.workouts.find(w => w.id === prior.id), prior);
  const saved = tables.workouts.find(w => w.id === id);
  assert.deepEqual([saved.startedAt, saved.endedAt, saved.note], ['2024-02-25T15:55:00.000Z', '2024-02-25T16:05:00.000Z', '补勾正式组']);
  data.workouts = tables.workouts;
  data.sets = tables.workout_sets;
  const home = mount(t, data, 'home', schedule).render();
  assert.ok(home.Button.some(b => b.label === '开始训练'));
  assert.equal(home.Metric.find(m => m.label === '本周训练').value, '0');
  const view = history.render();
  assert.deepEqual(view.TrainingCalendar[0].days.filter(d => d.count || d.today).map(d => [d.key, d.count, d.today]),
    [['2024-02-24', 1, false], ['2024-02-25', 1, false], ['2024-02-26', 0, true]]);
  const { weeks } = view.WeeklyTrainingGoal[0];
  assert.deepEqual(weeks.slice(0, 2).map(w => w.count), [0, 2]);
  assert.deepEqual(weeks[1].days.filter(d => d.trained).map(d => d.key), ['2024-02-24', '2024-02-25']);
  const review = trainingReview(data.workouts, data.sets, new Date(), 'recent');
  assert.equal(review.activeDays, 2);
  assert.deepEqual(review.weeks.at(-1).days.slice(-3).map(d => d.entries.map(e => e.id)), [['W'], [id], []]);
  await csv.render().Button[0].onPress();
  assert.deepEqual(csv.files[0].trimEnd().split('\r\n').slice(1), [
    '1,"2024-02-24","23:15","W","推",2,"正式组",10,8,"",""',
    '2,"2024-02-25","23:55","W","推",2,"正式组",10,8,"",""',
  ]);
}, 'Asia/Hong_Kong');

test('Los Angeles schedule preserves local and offset starts through three chained SQLite restores', async t => {
  t.mock.timers.setTime(Date.parse('2026-11-22T12:00:00Z'));
  const { library, open } = await sqlite(t);
  const { exportBackup, parseBackup, importBackup, mergeBackup } = library('backup');
  const { moveScheduledTraining, readTrainingSchedule } = library('database');
  const fixture = readFileSync(new URL('./fixtures/backup-v3.0.0.json', import.meta.url), 'utf8');
  for (const [startedAt, endedAt, day] of [
    ['2026-11-21T00:15:00.123456', '2026-11-21T00:30:00.654321', '2026-11-21'],
    ['2026-11-21T00:15:00.123456+08:00', '2026-11-21T00:30:00.654321+08:00', '2026-11-20'],
    ['2026-11-21T07:59:59.999999999Z', '2026-11-21T08:00:00.000000001Z', '2026-11-20'],
    ['2026-11-20T23:45:00.123456-0930', '2026-11-21T00:15:00.654321-0930', '2026-11-21'],
    ['2026-11-21', '2026-11-21', '2026-11-21'],
  ]) {
    const original = JSON.parse(fixture);
    Object.assign(original.tables.workouts[0], { startedAt, endedAt });
    original.tables.plans[0].createdAt = '2026-11-19T23:59:59.999999-03:30';
    original.tables.body_entries[0].recordedAt = '2026-11-21T00:01:00.000001';
    original.tables.food_entries[0].loggedAt = '2026-11-21T08:35:00.123456789+0800';
    let text = JSON.stringify(original);
    for (const [round, restore] of [importBackup, mergeBackup, importBackup].entries()) {
      const db = await open();
      await restore(db, parseBackup(text));
      // Feed the unmodified export to the next database, before probing a possible move.
      text = JSON.stringify(await exportBackup(db));
      const { tables, schedule: entries } = parseBackup(text);
      const context = `${startedAt}, round ${round + 1}`;
      assert.deepEqual(tables.workouts, original.tables.workouts, context);
      assert.deepEqual(tables.plans.find(p => p.id === 'p'), original.tables.plans[0], context);
      assert.deepEqual(tables.body_entries, original.tables.body_entries, context);
      assert.deepEqual(tables.food_entries, original.tables.food_entries, context);
      assert.deepEqual(entries, original.schedule, context);
      const keys = schedule.completedScheduleKeys(tables.workouts, tables.workout_sets);
      assert.deepEqual([...keys], [day + '/p'], context);
      const done = day === '2026-11-21';
      assert.equal(schedule.scheduleStatus(entries[0], '2026-11-22', keys), done ? '已完成' : '已错过', context);
      const move = moveScheduledTraining(db, entries[0], '2026-11-22');
      if (done) await assert.rejects(move, /训练记录/, context);
      else await move;
      assert.deepEqual((await readTrainingSchedule(db)).map(e => e.day), [done ? '2026-11-21' : '2026-11-22'], context);
    }
  }
}, 'America/Los_Angeles');

test('Los Angeles keeps a restored date-only Monday separate from a UTC start on local Sunday', async t => {
  const monday = '2026-06-01', sunday = '2026-05-31';
  t.mock.timers.setTime(Date.parse(monday + 'T12:00:00'));
  const { library, open } = await sqlite(t);
  const { exportBackup, parseBackup, importBackup } = library('backup');
  const seed = await exportBackup(await open());
  seed.tables.workouts.push({ ...workout('day', monday), endedAt: monday }, workout('instant', monday + 'T00:15:00Z'));
  seed.tables.workout_sets.push(set('day', 'barbell_bench'), set('instant', 'barbell_bench'));
  const db = await open();
  await importBackup(db, parseBackup(JSON.stringify(seed)));
  const { tables: { workouts, workout_sets: sets, exercises } } = await exportBackup(db);
  const legacy = workouts.find(w => w.id === 'day');
  assert.deepEqual([legacy.startedAt, legacy.endedAt], [monday, monday]);

  const history = mount(t, { workouts, sets }).render();
  const home = mount(t, { workouts, sets }, 'home').render();
  const review = library('training-review').trainingReview(workouts, sets, new Date(), 'recent');
  const { workoutExport, trainingCsv } = library('workout-csv');
  const rows = (start, end = start) => workoutExport(workouts, sets, exercises, start, end, false).rows;
  assert.deepEqual({
    june: history.FlatList[0].data.map(s => s.workout.id),
    weeks: history.WeeklyTrainingGoal[0].weeks.slice(0, 2).map(w => w.count),
    home: home.Metric.find(m => m.label === '本周训练').value,
    review: review.weeks.at(-1).days.slice(-2).map(d => d.entries.map(e => e.id)),
    card: library('workout-card').buildWorkoutCard(legacy, sets, exercises, 'kg', { showName: false, showExercises: false }).day,
    label: types.workoutStartLabel(legacy.startedAt),
    monday: rows(monday).map(r => r.workout),
    sunday: rows(sunday).map(r => r.workout),
  }, {
    june: ['day'], weeks: [1, 1], home: '1', review: [['instant'], ['day']],
    card: monday, label: '6月1日', monday: ['day'], sunday: ['instant'],
  });
  assert.ok(history.TrainingCalendar[0].canGoBack);
  const csv = trainingCsv(rows(sunday, monday)).split('\r\n');
  assert.match(csv[1], /^1,"2026-05-31","17:15","instant",/);
  assert.match(csv[2], /^2,"2026-06-01","","day",/);
}, 'America/Los_Angeles');

for (const [start, end, label] of [
  ['2026-06-01', '2026-06-01', '2026/6/1'],
  ['2026-06-02T00:15:00+09:00', '2026-06-02T00:45:00+09:00', '2026/6/1 08:15:00'],
]) {
  test(`Los Angeles compares merged Monday ${start} with late Sunday in local order`, async t => {
    t.mock.timers.setTime(Date.parse('2026-06-03T12:00:00'));
    const { library, open } = await sqlite(t);
    const { exportBackup, parseBackup, mergeBackup } = library('backup');
    const db = await open();
    const seed = await exportBackup(db);
    const planId = seed.tables.plans[0].id;
    seed.tables.workouts.push(
      { ...workout('sun', '2026-05-31T22:55:00-07:00'), endedAt: '2026-05-31T23:25:00-07:00', planId },
      { ...workout('mon', start), endedAt: end, planId },
      { ...workout('tue', '2026-06-02T11:00:00-07:00'), planId },
    );
    seed.tables.workout_sets.push(
      { ...set('sun', 'barbell_bench'), weight: 60 },
      { ...set('mon', 'barbell_bench'), weight: 70 },
      { ...set('tue', 'barbell_bench'), weight: 65 },
    );
    assert.equal((await mergeBackup(db, parseBackup(JSON.stringify(seed)))).workouts, 3);
    const { tables: { workouts, workout_sets: sets } } = await exportBackup(db);
    const page = mount(t, { workouts, sets, currentId: 'sun' }, 'compare');
    page.render().Field[0].onChangeText('2026/6/1');
    const { sessions, byExercise } = progress.buildTrainingProgress(workouts, sets);
    assert.deepEqual({
      matches: page.render().ListRow?.map(row => [row.title, row.subtitle]) ?? [],
      history: sessions.map(({ workout }) => {
        const previous = comparison.findWorkoutComparison(workout, workouts, sets)?.previousWorkout.id;
        const record = progress.workoutMilestones(workout, byExercise).find(m => m.metric === 'weight');
        return [workout.id, previous, record && [record.previous, record.value]];
      }),
    }, {
      matches: [['mon', label + ' · 1 组']],
      history: [['tue', 'mon', undefined], ['mon', 'sun', [60, 70]], ['sun', undefined, [0, 60]]],
    });
  }, 'America/Los_Angeles');
}

for (const [mode, heavyStart, heavyEnd, mondayEnd] of [
  ['merge', '2026-05-31T22:55:00-07:00', '2026-05-31T23:25:00-07:00', '2026-06-01'],
  ['replace', '2026-06-01T11:00:00-07:00', '2026-06-01T10:59:00-07:00', '2026-06-01T00:30:00-07:00'],
]) {
  test(`Los Angeles ${mode}: reuse and apply both save Monday's 70 kg over a heavier ${mode === 'merge' ? 'Sunday' : 'reversed session'}`, async t => {
    t.mock.timers.setTime(Date.parse('2026-06-02T11:00:00-07:00'));
    const { library, open } = await sqlite(t);
    const db = await open();
    const { exportBackup, importBackup, mergeBackup, parseBackup } = library('backup');
    const storage = library('workout-storage');
    const seed = await exportBackup(db);
    const planId = seed.tables.plans[0].id;
    const exercise = seed.tables.exercises.find(e => e.id === 'barbell_bench');
    seed.tables.workouts.push(
      { ...workout('heavy', heavyStart), endedAt: heavyEnd, planId },
      { ...workout('mon', '2026-06-01T00:00:00-07:00'), endedAt: mondayEnd, planId },
    );
    seed.tables.workout_sets.push(
      { ...set('heavy', exercise.id), weight: 80, targetReps: 8 },
      { ...set('mon', exercise.id), weight: 70 },
    );
    const restore = mode === 'merge' ? mergeBackup : importBackup;
    await restore(db, parseBackup(JSON.stringify(seed)));
    const history = (await exportBackup(db)).tables;
    assert.deepEqual(history.workouts.map(w => ({ ...w })), seed.tables.workouts);
    const id = await storage.startWorkoutFromPlan(db);
    await storage.addWorkoutExercise(db, id, exercise.id);
    const { workouts, workout_sets: sets } = (await exportBackup(db)).tables;
    const current = workouts.find(w => w.id === id);
    const target = sets.find(s => s.workoutId === id);
    const reference = comparison.findPreviousSetMatches(current, workouts, sets).get(target.id);
    const suggestion = library('progression').suggestProgression({ current, workouts, sets, exercise, weightUnit: 'kg' });
    const saved = async () => (await db.getFirstAsync('SELECT weight FROM workout_sets WHERE id = ?', target.id)).weight;
    await storage.reusePreviousWorkoutSet(db, target.id, reference.id, id);
    const reused = await saved();
    await storage.updateWorkoutSet(db, target.id, { weight: 45 }, id);
    await storage.applyWorkoutWeight(db, id, exercise.id, suggestion.weight);
    assert.deepEqual([reference.workoutId, reused, suggestion.baseline, suggestion.action, await saved()], ['mon', 70, 70, 'hold', 70]);
    await assert.rejects(storage.applyWorkoutWeight(db, id, exercise.id, 82.5), /建议已变化/);
    assert.equal(await saved(), 70);
    const after = (await exportBackup(db)).tables;
    assert.deepEqual(after.workouts.filter(w => w.id !== id), history.workouts);
    assert.deepEqual(after.workout_sets.filter(s => s.workoutId !== id), history.workout_sets);
  }, 'America/Los_Angeles');
}

for (const [startedAt, endedAt, eligible] of [
  // Midnight in Newfoundland was followed by a rollback into the previous day.
  ['2010-11-07T03:00:00Z', '2010-11-07T02:30:00Z', false],
  ['2010-11-07T02:30:00Z', '2010-11-07T03:00:00Z', true],
  ['2024-01-09T10:30:00.123900Z', '2024-01-09T10:30:00.123100Z', false],
]) {
  test(`draft loads follow elapsed time from ${startedAt} to ${endedAt}`, async t => {
    const { library, open } = await sqlite(t);
    const db = await open();
    const { exportBackup, importBackup, parseBackup } = library('backup');
    const { applyWorkoutWeight, reusePreviousWorkoutSet } = library('workout-storage');
    const seed = await exportBackup(db);
    const prior = { ...set('prior', 'barbell_squat'), weight: 92 };
    const draft = { ...set('draft', prior.exerciseId), completed: 0, weight: 31, reps: 4 };
    seed.tables.workouts.push(
      { ...workout('prior', startedAt), endedAt },
      { ...workout('draft', '2024-02-29T04:00:00Z'), endedAt: null },
    );
    seed.tables.workout_sets.push(prior, draft);
    await importBackup(db, parseBackup(JSON.stringify(seed)));
    const saved = async () => {
      const { weight, reps } = await db.getFirstAsync('SELECT weight, reps FROM workout_sets WHERE id = ?', draft.id);
      return [weight, reps];
    };
    const apply = applyWorkoutWeight(db, draft.workoutId, draft.exerciseId, 97);
    if (eligible) await apply;
    else await assert.rejects(apply, /没有可用的历史记录/);
    assert.deepEqual(await saved(), eligible ? [97, 4] : [31, 4]);
    const reuse = reusePreviousWorkoutSet(db, draft.id, prior.id, draft.workoutId);
    if (eligible) await reuse;
    else await assert.rejects(reuse, /上次组次已变更/);
    assert.deepEqual(await saved(), eligible ? [92, 8] : [31, 4]);
  }, 'America/St_Johns');
}

test('Los Angeles home and schedule keep a date-only draft on its start day across replacements', async t => {
  t.mock.timers.setTime(Date.parse('2026-11-21T12:00:00Z'));
  const { library, open } = await sqlite(t);
  const { exportBackup, parseBackup, importBackup } = library('backup');
  const { readActiveWorkout } = library('workout-storage');
  const { moveScheduledTraining, readTrainingSchedule } = library('database');
  const seed = await exportBackup(await open());
  seed.tables.plans.push({ id: 'P', name: '计划 P', note: '', createdAt: '2026-11-20' });
  seed.schedule.push({ day: '2026-11-21', planId: 'P' });
  seed.tables.workouts.push({ ...workout('W', '2026-11-21'), planId: 'P', endedAt: null });
  let text = JSON.stringify(seed);
  for (let round = 1; round <= 3; round++) {
    const db = await open();
    await importBackup(db, parseBackup(text));
    const active = { workout: await readActiveWorkout(db), sets: [] };
    assert.equal(active.workout.startedAt, '2026-11-21', 'round ' + round);
    const entries = await readTrainingSchedule(db);
    const screen = name => mount(t, { workouts: [], sets: [] }, name, entries, active).render();
    const home = screen('home').ListRow.find(row => row.title === '计划 P');
    const calendar = screen('schedule');
    assert.equal(home.subtitle, '进行中', 'round ' + round);
    assert.equal(calendar.IconButton.find(b => b.icon === 'play').label, '继续W', 'round ' + round);
    assert.ok(!calendar.Button?.some(b => b.label === '改期'), 'round ' + round);
    await assert.rejects(moveScheduledTraining(db, entries[0], '2026-11-22'), /训练记录/);
    text = JSON.stringify(await exportBackup(db));
  }
}, 'America/Los_Angeles');

// In each zone both starts share a UTC date, but local midnight changes the year and week.
for (const [zone, sundayNight] of [
  ['Asia/Shanghai', '2023-12-31T15:55:00Z'],
  ['America/Los_Angeles', '2024-01-01T07:55:00Z'],
]) {
  test(`${zone}: consecutive New Year workouts stay on separate weeks as home rolls into Monday`, async t => {
    t.mock.timers.setTime(Date.parse(sundayNight));
    const { library, open } = await sqlite(t);
    const db = await open();
    const storage = library('workout-storage');
    async function train(weight, note) {
      const id = await storage.startWorkoutFromPlan(db);
      await storage.addWorkoutExercise(db, id, 'barbell_bench');
      const row = await db.getFirstAsync('SELECT id FROM workout_sets WHERE workoutId = ?', id);
      await storage.updateWorkoutSet(db, row.id, { weight, reps: 5, completed: 1 });
      t.mock.timers.tick(240_000);
      assert.equal(await storage.finishActiveWorkout(db, id, note), true);
      return {
        workouts: await db.getAllAsync('SELECT * FROM workouts WHERE endedAt IS NOT NULL ORDER BY startedAt DESC'),
        sets: await db.getAllAsync('SELECT * FROM workout_sets'),
      };
    }

    const metrics = view => ['本周训练', '完成组数', '训练容量'].map(label => view.Metric.find(m => m.label === label).value);
    const home = mount(t, await train(60, '年末'), 'home');
    assert.deepEqual(metrics(home.render()), ['1', '1', '300']);
    t.mock.timers.tick(120_000); // 23:59 → 00:01 without remounting or resuming.
    const midnight = home.render();
    assert.deepEqual(metrics(midnight), ['0', '0', '0']);
    assert.equal(midnight.WeeklyTrainingGoal[0].weeks[0].days.find(d => d.today)?.key, '2024-01-01');
    assert.equal(midnight.ListRow.find(r => r.title === '自由训练').subtitle, '2023年12月31日 · 4 分钟');

    const data = await train(70, '元旦');
    assert.deepEqual(data.workouts.map(w => w.note), ['元旦', '年末']);
    const review = library('training-review').trainingReview(data.workouts, data.sets, new Date(), 'recent');
    assert.equal(review.activeDays, 2);
    assert.deepEqual(review.weeks.at(-1).days.slice(-2).map(d => [d.date, d.sessions]),
      [['2023-12-31', 1], ['2024-01-01', 1]]);
    const { weeks } = mount(t, data).render().WeeklyTrainingGoal[0];
    assert.deepEqual(weeks.slice(0, 2).map(w => [w.count, ...w.days.filter(d => d.trained).map(d => d.key)]),
      [[1, '2024-01-01'], [1, '2023-12-31']]);
    const monday = mount(t, data, 'home').render();
    assert.deepEqual(metrics(monday), ['1', '1', '350']);
    assert.equal(monday.ListRow.find(r => r.title === '自由训练').subtitle, '1月1日 · 4 分钟');
  }, zone);
}

for (const [saturday, sunday, monday, before, after, endHour] of [
  ['2024-03-09', '2024-03-10', '2024-03-11', '-05:00', '-04:00', '03'],
  ['2024-11-02', '2024-11-03', '2024-11-04', '-04:00', '-05:00', '01'],
]) {
  test(`New York ${sunday} clock change, midnight finish and edited backfill survive SQLite restore`, async t => {
    process.env.TZ = 'America/New_York';
    const { library, open } = await sqlite(t);
    const storage = library('workout-storage');
    const { exportBackup, parseBackup, importBackup, mergeBackup } = library('backup');
    const db = await open();
    async function train(start, end) {
      t.mock.timers.setTime(Date.parse(start));
      assert.equal(new Date().getHours(), Number(start.slice(11, 13)));
      const id = await storage.startWorkoutFromPlan(db);
      await storage.addWorkoutExercise(db, id, 'barbell_bench');
      const row = await db.getFirstAsync('SELECT id FROM workout_sets WHERE workoutId = ?', id);
      await storage.updateWorkoutSet(db, row.id, { weight: 60, reps: 5, completed: 1 });
      t.mock.timers.tick(600000);
      assert.equal(await storage.finishActiveWorkout(db, id, '已完成'), true);
      assert.equal(await storage.finishActiveWorkout(db, id, '重试'), false);
      const saved = await db.getFirstAsync('SELECT * FROM workouts WHERE id = ?', id);
      assert.equal(saved.startedAt, new Date(start).toISOString());
      assert.equal(saved.endedAt, new Date(end).toISOString());
      assert.equal(types.durationLabel(saved.startedAt, saved.endedAt), '10 分钟');
      return id;
    }
    // Leave the calendar mounted for the whole 23- or 25-hour Sunday, without a resume event.
    t.mock.timers.setTime(Date.parse(sunday + 'T00:00:00' + before));
    const calendar = mount(t, { workouts: [], sets: [] });
    const today = () => calendar.render().TrainingCalendar[0].days.find(d => d.today).key;
    assert.equal(today(), sunday);
    const dst = await train(sunday + 'T01:55:00' + before, sunday + 'T' + endHour + ':05:00' + after);
    assert.equal(new Date().getHours(), Number(endHour));
    const night = await train(sunday + 'T23:55:00' + after, monday + 'T00:05:00' + after);
    assert.equal(today(), monday);
    const backup = async db => parseBackup(JSON.stringify(await exportBackup(db)));
    const late = await backup(db);
    const entry = { ...workout('late', saturday + 'T23:55:00' + before), endedAt: sunday + 'T00:05:00' + before };
    const press = set('late', 'barbell_bench');
    late.tables.workouts = [entry];
    late.tables.workout_sets = [press];
    assert.equal((await mergeBackup(db, late)).workouts, 1);
    await storage.editFinishedWorkout(db, entry.id, { ...entry, note: '补记', sets: [{ ...press, weight: 45 }] });
    assert.equal((await db.getFirstAsync('SELECT weight FROM workout_sets WHERE id = ?', press.id)).weight, 45);
    await storage.editFinishedWorkout(db, entry.id, { ...entry, note: '修正', sets: [{ ...press, weight: 50, reps: 7 }] });
    assert.equal((await mergeBackup(db, late)).workouts, 0);
    const saved = await backup(db);
    const fresh = await open();
    await importBackup(fresh, saved);
    const restored = await backup(fresh);
    assert.deepEqual(restored.tables.workouts, saved.tables.workouts);
    assert.deepEqual(restored.tables.workout_sets, saved.tables.workout_sets);
    for (const { tables: { workouts, workout_sets: sets } } of [saved, restored]) {
      assert.equal(sets.length, 3);
      assert.deepEqual(workouts.find(w => w.id === 'late'), { ...entry, note: '修正' });
      const view = mount(t, { workouts, sets }).render();
      assert.deepEqual(view.FlatList[0].data.map(s => [s.workout.id, s.day, s.volume]),
        [[night, sunday, 300], [dst, sunday, 300], ['late', saturday, 350]]);
      assert.deepEqual(view.TrainingCalendar[0].days.filter(d => d.count).map(d => [d.key, d.count]), [[saturday, 1], [sunday, 2]]);
      const { weeks } = view.WeeklyTrainingGoal[0];
      assert.deepEqual(weeks.map(w => w.count), [0, 2, 0, 0]);
      assert.equal(weeks[0].days[0].key, monday);
      const review = library('training-review').trainingReview(workouts, sets, new Date(), 'recent');
      assert.deepEqual([review.sessions, review.activeDays, review.sets], [3, 2, 3]);
    }
  });
}
