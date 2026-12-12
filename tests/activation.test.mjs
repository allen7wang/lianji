import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { loadSource } from '../scripts/qa/load-source.mjs';

const { starterGoals, starterWeekdays, recommendStarter } = loadSource(resolve('src/lib/starter-week.ts'));
const { gearOptions, buildProgramCalendar } = loadSource(resolve('src/lib/program-calendar.ts'));
const { trainingReview, offerPrice, surveyResponse } = loadSource(resolve('src/lib/training-review.ts'));
const { plusDays, localDayKey } = loadSource(resolve('src/lib/training-progress.ts'));
const first = new Date(2026, 9, 16, 12);
const at = offset => plusDays(first, offset);
const day = n => localDayKey(at(n));

function data(offsets) {
  const workouts = offsets.map((offset, i) => ({
    id: 'sensitive-id-' + i, name: 'private-name', note: 'private-note',
    startedAt: at(offset).toISOString(), endedAt: new Date(+at(offset) + 60000).toISOString(),
  }));
  const sets = workouts.map(w => ({ workoutId: w.id, completed: 1, reps: 10, weight: 65, kind: 'working' }));
  return { workouts, sets };
}
test('starter guide always returns a real plan with the selected first-week frequency', () => {
  for (const goal of starterGoals) for (const gear of gearOptions) for (const count of [1, 2]) {
    const { program, fallback } = recommendStarter(goal, gear);
    assert.equal(fallback, goal !== '入门' && gear !== '健身房');
    assert.ok(program.days.length >= count);
    if (gear !== '健身房') assert.equal(program.sport, undefined);
    const pattern = { startDay: day(0), weeks: 1, weekdays: starterWeekdays(first.getDay(), count) };
    const entries = buildProgramCalendar(program, pattern, day(0));
    assert.deepEqual(entries.map(entry => entry.day), [day(0), day(3)].slice(0,count));
    assert.deepEqual(entries.map(entry => entry.planId), program.days.slice(0,count).map(d => 'template:' + program.id + ':' + d.id));
  }
  assert.equal(recommendStarter('半马','健身房').program.id,'half-marathon-strength');
  assert.equal(recommendStarter('骑行','健身房').program.id,'cycling-strength');
});
test('only completed formal work counts, no empty, duplicate or future sessions', () => {
  assert.equal(trainingReview([], [], first, 'recent'), null);
  const { workouts, sets } = data([0, 0, 1, 2, 3, 4, 9, 10]);
  sets[2].completed = 0;
  sets[3].kind = 'warmup';
  workouts[4].endedAt = null;
  sets[5].reps = 0;
  workouts[6].startedAt = 'invalid';
  sets.push({ ...sets[0], unit: 'seconds' });
  const report = trainingReview([...workouts, workouts[0]], sets, at(5), 'first');
  assert.deepEqual([report.activeDays, report.sessions, report.sets], [1, 2, 3]);
  assert.equal(report.weeks[0].observed, 6);
  assert.equal(report.weeks[1].observed, 0);
  assert.equal(report.previous, null);
});
test('first four weeks classify W4 only after 28 full local days, including DST boundaries', () => {
  const { workouts, sets } = data([0,6,7,20,21,27,28]);
  const partial = trainingReview(workouts, sets, at(27), 'first');
  assert.equal(partial.fourthWeek, null);
  const full = trainingReview(workouts.reverse(), sets, at(28), 'first');
  assert.equal(full.from, day(0));
  assert.equal(full.to, day(27));
  assert.equal(full.fourthWeek, true);
  assert.deepEqual(full.weeks.map(w => w.activeDays), [2,1,1,2]);
  const other = data([0,20,28]);
  assert.equal(trainingReview(other.workouts, other.sets, at(28), 'first').fourthWeek, false);
});
test('rolling comparison has no overlap or invented prior zero', () => {
  const { workouts, sets } = data([0,0,27,28,54,55]);
  assert.equal(trainingReview(workouts, sets, at(54), 'recent').previous, null);
  const report = trainingReview(workouts, sets, at(55), 'recent');
  assert.equal(report.previous.to, day(27));
  assert.equal(report.from, day(28));
  assert.equal(report.activeDays, 3);
  assert.equal(report.previous.activeDays, 2);
  assert.equal(report.previous.sessions, 3);
});
test('price accepts only assigned values and the optional export is a whitelist', () => {
  assert.equal(offerPrice('98'), 98);
  for (const value of [undefined, 'cut-price', '999', ['98']]) assert.equal(offerPrice(value), 68);
  const { workouts, sets } = data([0, 2, 9, 21]);
  const current = trainingReview(workouts, sets, at(8), 'first');
  const basic = surveyResponse(68, '还要考虑', '成果卡分享');
  assert.deepEqual(basic, { schema:'trail.pro.survey.v1', offerCNY:68, choice:'还要考虑', benefit:'成果卡分享' });
  const report = surveyResponse(98, '愿意买断', '四周对照', current);
  assert.deepEqual(report.firstFourWeeks, {activeDays:[2,0,null,null], week4Return:null});
  assert.throws(() => surveyResponse(1,'愿意买断','四周对照'));
  assert.throws(() => surveyResponse(68,'任意文本','四周对照'));
  assert.doesNotMatch(JSON.stringify([current.card,report]), /sensitive|private|2026-|weight|exerciseId|workoutId/);
});

const { pilotProgress } = loadSource(resolve('src/lib/pilot-progress.ts'));
const progress = (days, offset, joined = day(0), imported = false) => {
  const { workouts, sets } = data(days);
  return pilotProgress(trainingReview(workouts, sets, at(offset), 'first'), joined, at(offset), imported);
};
test('anonymous pilot observes whole calendar windows and splits same-day repeats', () => {
  const schema = 'trail.pilot.progress.v1';
  const early = { schema, cohort:'new', secondSession:null, secondDay:null, week4Return:null };
  assert.deepEqual(progress([0,0,1],6),early);
  assert.deepEqual(progress([0,0,7],7),{...early,secondSession:true,secondDay:false});
  assert.deepEqual(progress([0,7,20,28],28),{...early,secondSession:false,secondDay:false,week4Return:false});
  for (const date of [21,27]) {
    assert.equal(progress([0,6,date],27).week4Return,null);
    assert.deepEqual(progress([0,6,date],28),{...early,secondSession:true,secondDay:true,week4Return:true});
  }
  assert.deepEqual(progress([3,4],7),early);
});
test('old, imported and not-yet-started records reveal no training dates or counts', () => {
  const schema = 'trail.pilot.progress.v1';
  assert.deepEqual(progress([0,6,21],29,day(1)),{schema,cohort:'history'});
  assert.deepEqual(progress([0,6,21],29,day(0),true),{schema,cohort:'history'});
  assert.deepEqual(progress([],29),{schema,cohort:'notStarted'});
  for(const joined of ['', '2026-02-30', day(30)]) assert.equal(progress([0],29,joined),null);
});

const { reviewCsv, reviewSchedule } = loadSource(resolve('src/lib/training-review.ts'));

test('drill-down orders valid sessions by local start and never shares details in the public card', () => {
  const { workouts, sets } = data([0,0,2]);
  workouts[1].startedAt = new Date(+first - 3600000).toISOString();
  sets[2].kind = 'warmup';
  const report = trainingReview([...workouts, workouts[1]], sets, at(3), 'first');
  const days = report.weeks[0].days;
  assert.deepEqual(days[0].entries.map(row => row.id), [workouts[1].id, workouts[0].id]);
  assert.deepEqual(days[2].entries, []);
  assert.doesNotMatch(JSON.stringify([days[0].entries,report.card]), /private-note/);
  assert.doesNotMatch(JSON.stringify(report.card), /sensitive|private|2026-/);
});
test('calendar reconciliation checks exact day and plan and counts incoming and missed separately', () => {
  const { workouts, sets } = data([0,1,1]);
  workouts.forEach(w => {w.planId = 'push';});
  sets[1].kind = sets[2].kind = 'warmup';
  const today = at(2);
  const report = trainingReview(workouts, sets, today, 'first');
  const rows = [0,0,1,2,27,28].map(offset => ({ day:day(offset), planId:'push' }));
  rows.push({ day:day(0), planId:'pull' });
  const summary = reviewSchedule(report, rows.reverse(), workouts, sets, today);
  assert.deepEqual([summary.completed,summary.missed,summary.upcoming], [2,1,2]);
  assert.deepEqual(summary.items.map(row => row.day), [day(0),day(0),day(1),day(2),day(27)]);
  assert.equal(summary.items.find(row => row.planId === 'pull').status,'已错过');
  assert.equal(report.activeDays, 1);
});
test('CSV includes 28 local dates and distinguishes observed zero from future days without names or IDs', () => {
  const {workouts,sets} = data([0,0]);
  const csv = reviewCsv(trainingReview(workouts, sets, at(1), 'first'));
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines.length, 29);
  assert.deepEqual(lines.slice(1,4), [day(0)+',已观察,2,2',day(1)+',已观察,0,0',day(2)+',观察期外,,']);
  assert.equal(lines.at(-1), day(27)+',观察期外,,');
  assert.doesNotMatch(csv,/sensitive|private/);
});
