import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { transformFileSync } = require('@babel/core');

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
const modules = {
  '@/lib/types': types, '@/lib/training-progress': progress,
  '@/lib/units': source('lib/units.ts')(),
  '@/lib/history-search': source('lib/history-search.ts')(),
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
  return { useState, useMemo: memoSlot, useEffect, render };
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

function mount(t, data = sample()) {
  const originalZone = process.env.TZ;
  t.after(() => {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
  });
  process.env.TZ = 'UTC';
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2024-02-29T04:00Z') });
  const page = hooks(t);
  const report = hooks(t);
  let change;
  const AppState = { addEventListener(event, callback) {
    assert.equal(event, 'change');
    change = callback;
    return { remove() { change = undefined; } };
  } };
  let nodes;
  function jsx(type, props) {
    (nodes[typeof type === 'function' ? type.name : type] ??= []).push(props);
    return { type, props };
  }
  const components = { Segmented: 'Segmented', Metric: 'Metric', ProgressTrack: 'ProgressTrack', Txt: 'Txt' };
  const theme = { makeStyles: () => () => ({}), useTheme: () => ({ c: {} }) };
  const imports = {
    ...modules, react: page, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': { AppState, FlatList: 'FlatList', Pressable: 'Pressable' },
    'expo-router': { useLocalSearchParams: () => ({}) }, '@expo/vector-icons': {},
    '@/lib/data': { useHistory: () => data, useLibrary: () => ({ ready: true, preferences: { weightUnit: 'kg' }, exercises }) },
    '@/ui/components': components, '@/ui/theme': theme, '@/ui/set-display': { toDisplayWeight: kg => kg },
    '@/ui/training-progress-calendar': { TrainingCalendar: 'TrainingCalendar' },
    '@/ui/weekly-training-goal': { WeeklyTrainingGoal: 'WeeklyTrainingGoal' },
    '@/ui/training-progress-chart': {}, '@/ui/training-progress-exercise': { ExerciseProgressView: 'ExerciseProgressView' },
  };
  const { WeeklyMuscleReview } = weekly({ ...imports, react: report, './components': components, './theme': theme });
  const { default: History } = history({
    ...imports, '@/lib/use-training-date': trainingDate(imports), '@/ui/weekly-muscle-review': { WeeklyMuscleReview },
  });
  function render() {
    nodes = {};
    page.render(History);
    if (nodes.WeeklyMuscleReview) report.render(WeeklyMuscleReview, nodes.WeeklyMuscleReview[0]);
    return nodes;
  }
  render(); // Flush useTrainingDate's mount effect before interacting.
  return {
    render,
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
