import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadSource } from './qa/load-source.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function database(filename = ':memory:') {
  const native = new DatabaseSync(filename);
  const transaction = async task => {
    native.exec('BEGIN IMMEDIATE');
    try { await task(); native.exec('COMMIT'); }
    catch (error) { native.exec('ROLLBACK'); throw error; }
  };
  const db = {
    execAsync: async sql => native.exec(sql),
    getAllAsync: async (sql, ...args) => native.prepare(sql).all(...args),
    getFirstAsync: async (sql, ...args) => native.prepare(sql).get(...args) ?? null,
    runAsync: async (sql, ...args) => native.prepare(sql).run(...args),
    withTransactionAsync: async task => transaction(task),
    withExclusiveTransactionAsync: async task => transaction(() => task(db)),
  };
  return { native, db };
}

const { migrate, SCHEMA_VERSION, readWeeklyGoal, writeWeeklyGoal, readTrainingSchedule, insertScheduledTraining, removeScheduledTraining, readFavoritePlanIds, writePlanFavorite } = loadSource(path.join(root, 'src/lib/database.ts'));
const { trainingPrograms, templatePlanId } = loadSource(path.join(root, 'src/lib/plan-templates.ts'));
const { importPlanTemplate } = loadSource(path.join(root, 'src/lib/import-plan-template.ts'));
const { startWorkoutFromPlan, repeatWorkoutFromHistory, addWorkoutExercise, appendWorkoutSet, editFinishedWorkout, reusePreviousWorkoutSet, replaceWorkoutExercise, moveWorkoutExercise } = loadSource(path.join(root, 'src/lib/workout-storage.ts'));
const { volumeOf } = loadSource(path.join(root, 'src/lib/types.ts'));
const media = loadSource(path.join(root, 'assets/exercises/exercise-demos.json'));
const { breathingProfiles, breathingProfileFor, breathingPhases, breathingPhaseAt, newBreathingSession, breathingElapsedMs, pauseBreathingSession, resumeBreathingSession } = loadSource(path.join(root, 'src/lib/breathing.ts'));
assert.equal(breathingProfiles.length, 4);
for (const profile of breathingProfiles) {
  assert.ok(profile.inhaleSeconds > 0 && profile.exhaleSeconds > 0);
  assert.ok([profile.inhaleSeconds, profile.holdInSeconds, profile.exhaleSeconds, profile.holdOutSeconds].every(value => Number.isInteger(value) && value >= 0 && value <= 10));
  const cycle = breathingPhases(profile).reduce((sum, phase) => sum + phase.seconds, 0);
  assert.equal(breathingPhaseAt(profile, cycle).label, '吸气');
  assert.equal(breathingPhaseAt(profile, cycle).completedCycles, 1);
  assert.equal(breathingProfileFor({ name: profile.name, isCustom: 1 }), undefined);
  assert.equal(breathingProfileFor({ name: profile.name, isCustom: 0 }).id, profile.id);
}
const box = breathingProfiles.find(profile => profile.id === 'box_breathing');
assert.deepEqual([0, 4, 8, 12, 16].map(second => breathingPhaseAt(box, second).label), ['吸气', '吸后停留', '呼气', '呼后停留', '吸气']);
assert.equal(breathingPhaseAt(box, 64).completedCycles, 4);
const gentle = breathingProfiles.find(profile => profile.id === 'diaphragmatic_breathing');
assert.equal(breathingPhases(gentle).length, 2);
assert.equal(breathingPhaseAt(gentle, 4).label, '呼气');
assert.equal(breathingPhaseAt(gentle, 8).scale, 0.6);
assert.equal(breathingPhaseAt(gentle, -1).label, '吸气');
let session = resumeBreathingSession(newBreathingSession(), 1000);
session = pauseBreathingSession(session, 4000);
assert.equal(breathingElapsedMs(session, 100000), 3000, 'Background and pause time must not count');
session = resumeBreathingSession(session, 110000);
assert.equal(breathingElapsedMs(session, 112000), 5000, 'Resume preserves prior active progress');
assert.equal(breathingElapsedMs(newBreathingSession(), 112000), 0, 'Restart resets progress');
const breathPrograms = trainingPrograms.filter(program => program.category === '呼吸训练');
assert.equal(breathPrograms.length, 6);
assert.ok(breathPrograms.flatMap(program => program.days.flatMap(day => day.exercises)).every(item => breathingProfileFor({ name: item.name, isCustom: 0 }) && item.unit === 'seconds' && item.restSeconds === 0));
assert.equal(trainingPrograms.length, 34);
assert.equal(trainingPrograms.reduce((total, program) => total + program.days.length, 0), 69);
const dayIds = trainingPrograms.flatMap(program => program.days.map(day => templatePlanId(program.id, day.id)));
assert.equal(new Set(dayIds).size, 69);
for (const program of trainingPrograms) {
  for (const field of ['category', 'level', 'frequency', 'description']) assert.ok(program[field]?.trim());
  assert.ok(program.equipment.length && program.guidance.length);
  for (const day of program.days) {
    assert.ok(day.exercises.length > 0);
    for (const exercise of day.exercises) {
      assert.ok(Number.isInteger(exercise.sets) && exercise.sets > 0);
      assert.ok(Number.isInteger(exercise.reps) && exercise.reps > 0);
      assert.ok(media.some(item => item.name === exercise.name), `Missing animation: ${exercise.name}`);
      assert.ok(exercise.unit === undefined || ['reps', 'seconds'].includes(exercise.unit));
      assert.ok(exercise.restSeconds === undefined || (Number.isInteger(exercise.restSeconds) && exercise.restSeconds >= 0 && exercise.restSeconds <= 600));
    }
  }
}

assert.equal(new Set(trainingPrograms.map(program => program.id)).size, 34);
for (const sport of ['短跑', '半马', '全马', '游泳', '铁三', '自行车', '登山', '篮球', '羽毛球']) {
  const program = trainingPrograms.find(program => program.sport === sport);
  assert.ok(program && program.category === '专项力量' && program.days.length === 2, sport);
}
assert.ok(trainingPrograms.find(program => program.id === 'hiit-full-body').days.every(day => day.exercises.every(item => item.unit === 'seconds' && item.restSeconds === 40)));
assert.ok(trainingPrograms.find(program => program.id === 'interval-20-10').days.every(day => day.exercises.every(item => item.sets === 8 && item.reps === 20 && item.restSeconds === 10)));
assert.equal(media.length, 55);
assert.equal(new Set(media.map(demo => demo.id)).size, media.length, 'Duplicate demo IDs');
assert.equal(new Set(media.map(demo => demo.name)).size, media.length, 'Duplicate demo names');
const { demoFor, demoSource, demoMediaLabel } = loadSource(path.join(root, 'src/lib/exercise-demos.ts'));
for (const demo of media) {
  for (const field of ['id', 'name', 'caption', 'source']) assert.ok(typeof demo[field] === 'string' && demo[field].trim(), `${demo.id}: invalid ${field}`);
  for (const field of ['asset', 'gifUrl', 'mediaId', 'sourceUrl', 'license', 'licenseUrl', 'mediaKind', 'referenceUrl']) {
    assert.ok(demo[field] === undefined || typeof demo[field] === 'string', `${demo.id}: ${field} must decode as an optional Swift string`);
  }
  for (const field of ['gifUrl', 'sourceUrl', 'licenseUrl', 'referenceUrl']) if (demo[field]) assert.match(demo[field], /^https:\/\//, `${demo.id}: invalid ${field}`);
  const breathing = breathingProfiles.some(profile => profile.id === demo.id && profile.name === demo.name);
  assert.equal(Number(!!demo.asset) + Number(!!demo.gifUrl), breathing ? 0 : 1, `${demo.id}: ambiguous or missing media source`);
  assert.equal(demoFor({ name: demo.name, isCustom: 0 })?.id, demo.id);
  assert.equal(demoFor({ name: demo.name, isCustom: 1 }), undefined, 'Same-name custom exercises must stay independent');
  if (demo.asset) assert.equal(demoSource(demo), path.join(root, 'assets/exercises', demo.asset), `${demo.id}: RN asset registry mismatch`);
  if (demo.gifUrl) {
    assert.match(demo.gifUrl, /^https:\/\//);
    assert.deepEqual(demoSource(demo), { uri: demo.gifUrl });
  }
}
assert.equal(typeof demoMediaLabel, 'function', 'Demos must disclose whether they are offline or need a network');
assert.equal(demoMediaLabel(media.find(demo => demo.id === 'barbell_bench')), '离线真人');
assert.equal(demoMediaLabel({ ...media.find(demo => demo.id === 'barbell_bench'), source: 'FitnessScape / Wikimedia Commons', mediaKind: 'real' }), '离线真人', 'Real footage must not be mislabeled merely because it is not from wger');
assert.equal(demoMediaLabel(media.find(demo => demo.id === 'bird_dog')), '离线示意');
assert.equal(demoMediaLabel(media.find(demo => demo.id === 'barbell_squat')), '离线真人');
assert.equal(demoMediaLabel(media.find(demo => demo.id === 'deadlift')), '离线示意');
assert.equal(media.filter(demo => demo.asset).length, 51);
assert.equal(media.filter(demo => demo.gifUrl).length, 0);
for (const demo of media) {
  assert.ok(['real', 'illustration', 'breathing'].includes(demo.mediaKind), `${demo.id}: unknown media style`);
  assert.ok(Number.isFinite(demo.aspectRatio) && demo.aspectRatio >= 0.5 && demo.aspectRatio <= 3, `${demo.id}: invalid display aspect ratio`);
  if (demo.referenceUrl) assert.equal(demo.mediaKind, 'illustration', 'Optional online references must not replace the offline primary animation');
}
assert.equal(demoMediaLabel(media.find(demo => demo.id === 'box_breathing')), '离线呼吸');
const guides = loadSource(path.join(root, 'assets/exercises/exercise-guides.json'));
const { guideFor } = loadSource(path.join(root, 'src/lib/exercise-demos.ts'));
assert.equal(typeof guideFor, 'function', 'Every built-in demonstration needs offline instruction lookup');
assert.equal(guides.length, media.length, 'Teaching coverage must match the demo catalog');
assert.deepEqual(new Set(guides.map(guide => guide.id)), new Set(media.map(demo => demo.id)));
for (const demo of media) {
  const guide = guideFor({ name: demo.name, isCustom: 0 });
  assert.equal(guide?.id, demo.id);
  for (const [field, count] of [['steps', 3], ['cues', 2], ['mistakes', 2]]) {
    assert.equal(guide[field]?.length, count, `${demo.id}: incomplete ${field}`);
    assert.ok(guide[field].every(line => typeof line === 'string' && line.trim().length > 0));
  }
  assert.equal(guideFor({ name: demo.name, isCustom: 1 }), undefined);
}
assert.equal(guideFor({ name: '不存在的动作', isCustom: 0 }), undefined);
// Frequently used lifts must play on a fresh install without network access.
const offlineLifts = ['barbell_bench', 'incline_dumbbell_press', 'dips', 'seated_row', 'dumbbell_rdl', 'leg_press', 'leg_curl', 'calf_raise', 'lateral_raise', 'reverse_fly', 'barbell_curl', 'hammer_curl', 'skull_crusher', 'pull_up', 'dumbbell_shoulder_press'];
for (const demoId of offlineLifts) {
  const demo = media.find(item => item.id === demoId);
  assert.ok(demo?.asset, `Missing offline demonstration: ${demoId}`);
  assert.equal(demo.license, 'CC BY-SA 4.0', `Missing media credit: ${demoId}`);
  assert.match(demo.source, /Goulart/);
}
const sourceRecords = loadSource(path.join(root, 'assets/exercises/media-sources.json'));
const additionalFootage = ['barbell_row', 'overhead_press', 'barbell_squat', 'leg_extension', 'bodyweight_squat', 'push_up', 'hanging_leg_raise', 'kettlebell_swing', 'romanian_deadlift'];
assert.equal(new Set(sourceRecords.map(record => record.id)).size, sourceRecords.length, 'Duplicate imported media records');
assert.deepEqual(new Set(sourceRecords.map(record => record.id)), new Set([...offlineLifts, ...additionalFootage]), 'Reviewed source records must cover both imported media batches');
for (const record of sourceRecords) {
  const demo = media.find(item => item.id === record.id);
  assert.equal(demo.asset, record.asset);
  assert.equal(demo.sourceUrl, record.sourceUrl);
  assert.equal(demo.licenseUrl, record.licenseUrl);
  assert.match(record.sourceSha256, /^[a-f0-9]{64}$/);
  assert.match(record.downloadUrl ?? record.videoUrl, /^https:\/\//);
  assert.match(record.metadataUrl, /^https:\/\//);
  assert.equal(demo.mediaKind, 'real');
  assert.ok(record.author?.trim());
  assert.ok(record.durationSeconds > 0 && record.fps > 0 && record.width >= 180);
}
for (const demo of media) if (demo.asset) {
  const bytes = fs.readFileSync(path.join(root, 'assets/exercises', demo.asset));
  assert.ok(['GIF87a','GIF89a'].includes(bytes.subarray(0, 6).toString()), demo.asset);
}
assert.equal(volumeOf([{ completed: 1, weight: 20, reps: 30, unit: 'seconds' }, { completed: 1, weight: 10, reps: 8, unit: 'reps' }]), 80);
const { native, db } = database();
const plans = () => native.prepare('SELECT * FROM plans ORDER BY id').all();
const items = () => native.prepare('SELECT * FROM plan_items ORDER BY id').all();
await migrate(db);
const seededExercises = native.prepare('SELECT * FROM exercises ORDER BY id').all();
const { filterExercises, bestWeightsByExercise } = loadSource(path.join(root, 'src/lib/exercise-library.ts'));
const allFilters = { query: '', muscle: '全部' };
assert.equal(filterExercises(seededExercises, allFilters).length, seededExercises.length);
const offlineExercises = filterExercises(seededExercises, { ...allFilters, offlineOnly: true });
assert.deepEqual(new Set(offlineExercises.map(exercise => exercise.name)), new Set(media.filter(demo => !demo.gifUrl).map(demo => demo.name)), 'Offline filtering includes bundled GIFs and breathing, not remote sources');
const customBench = { id: 'custom-bench', name: 'Bench Press', muscle: '胸', equipment: 'Dumbbell', isCustom: 1 };
assert.deepEqual(filterExercises([customBench], { query: '  bench   DUMBBELL 胸  ', muscle: '全部' }), [customBench], 'Search is case-insensitive and combines spaced name/equipment/muscle terms');
assert.equal(filterExercises([customBench], { ...allFilters, muscle: '腿' }).length, 0);
const renamedCustom = { ...seededExercises[0], id: 'custom-same-name', isCustom: 1 };
assert.equal(filterExercises([renamedCustom], { ...allFilters, offlineOnly: true }).length, 0, 'Custom exercises cannot inherit offline status from a built-in name');
const sampleSet = { id: 'sample', workoutId: 'sample-workout', exerciseId: 'bench', sortOrder: 0, setNumber: 1, weight: 0, reps: 10, completed: 1 };
assert.deepEqual(bestWeightsByExercise([
  sampleSet,
  { ...sampleSet, weight: 30 },
  { ...sampleSet, weight: 25 },
  { ...sampleSet, weight: 100, completed: 0 },
  { ...sampleSet, weight: Number.NaN },
  { ...sampleSet, weight: Number.POSITIVE_INFINITY },
  { ...sampleSet, exerciseId: 'row', weight: 20 },
]), new Map([['bench', 30], ['row', 20]]), 'Best-weight lookup uses only completed positive finite weights, without displaying a zero-weight record');
const originals = { plans: plans(), items: items() };
assert.equal(originals.plans.length, 3);
for (const program of trainingPrograms) {
  assert.equal(await importPlanTemplate(db, program.id), program.days.length);
}
assert.equal(plans().length, 72);
for (const original of originals.plans) assert.deepEqual(plans().find(plan => plan.id === original.id), original);
for (const original of originals.items) assert.deepEqual(items().find(item => item.id === original.id), original);
const hiitId = 'template:hiit-full-body:a';
const hiitItems = items().filter(item => item.planId === hiitId);
assert.ok(hiitItems.length === 3 && hiitItems.every(item => item.unit === 'seconds' && item.reps === 20 && item.restSeconds === 40));
const workoutId = await startWorkoutFromPlan(db, hiitId);
assert.equal(await startWorkoutFromPlan(db, hiitId), workoutId);
const started = native.prepare('SELECT * FROM workout_sets WHERE workoutId = ?').all(workoutId);
assert.equal(started.length, 12);
assert.ok(started.every(set => set.unit === 'seconds' && set.reps === 20 && set.restSeconds === 40));
assert.match(native.prepare('SELECT note FROM workouts WHERE id = ?').get(workoutId).note, /计时/);
await appendWorkoutSet(db, workoutId, started[0].exerciseId);
const appended = native.prepare('SELECT * FROM workout_sets WHERE workoutId = ? AND exerciseId = ? ORDER BY setNumber DESC LIMIT 1').get(workoutId, started[0].exerciseId);
assert.equal(appended.setNumber, 5);
assert.equal(appended.unit, 'seconds');
assert.equal(appended.restSeconds, 40);
native.prepare('UPDATE workouts SET endedAt = ? WHERE id = ?').run('2026-10-03', workoutId);
await assert.rejects(repeatWorkoutFromHistory(db, 'missing-workout'), /没有找到/);
await assert.rejects(repeatWorkoutFromHistory(db, workoutId), /没有完成的组/);
const repetitions = started.filter(set => set.sortOrder === 0);
native.prepare('UPDATE workout_sets SET completed = 1, reps = 25, weight = 12.5 WHERE id IN (?, ?)').run(repetitions[0].id, repetitions[2].id);
native.prepare('UPDATE workout_sets SET completed = 1, reps = 8, weight = 20, unit = ?, restSeconds = 0 WHERE id = ?').run('reps', started.find(set => set.sortOrder === 1).id);
const findWorkout = native.prepare('SELECT * FROM workouts WHERE id = ?');
const workoutSets = native.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder, setNumber');
const originalWorkout = findWorkout.get(workoutId);
const originalSets = workoutSets.all(workoutId);
native.exec(`CREATE TRIGGER fail_repeat BEFORE INSERT ON workout_sets WHEN NEW.sortOrder = 1 BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);
await assert.rejects(repeatWorkoutFromHistory(db, workoutId), /forced failure/);
assert.equal(native.prepare('SELECT COUNT(*) AS count FROM workouts WHERE endedAt IS NULL').get().count, 0, 'Failed repeat must roll back its draft');
assert.equal(native.prepare('SELECT COUNT(*) AS count FROM workout_sets').get().count, originalSets.length, 'Failed repeat must roll back copied sets');
native.exec('DROP TRIGGER fail_repeat');
const repeatedId = await repeatWorkoutFromHistory(db, workoutId);
assert.ok(repeatedId && repeatedId !== workoutId);
const repeatedWorkout = findWorkout.get(repeatedId);
assert.equal(repeatedWorkout.planId, hiitId);
assert.equal(repeatedWorkout.name, originalWorkout.name);
assert.equal(repeatedWorkout.note, '');
assert.equal(repeatedWorkout.endedAt, null);
const repeatedSets = workoutSets.all(repeatedId);
assert.deepEqual(repeatedSets.map(({ sortOrder, setNumber, weight, reps, completed, unit, restSeconds }) => [sortOrder, setNumber, weight, reps, completed, unit, restSeconds]), [
  [0, 1, 12.5, 25, 0, 'seconds', 40], [0, 2, 12.5, 25, 0, 'seconds', 40], [1, 1, 20, 8, 0, 'reps', 0],
]);
assert.deepEqual(repeatedSets.map(set => set.exerciseId), originalSets.filter(set => set.completed).map(set => set.exerciseId));
assert.ok(repeatedSets.every(set => !originalSets.some(original => original.id === set.id)));
assert.equal(await repeatWorkoutFromHistory(db, workoutId), null, 'Repeat must preserve the existing draft');
assert.deepEqual(findWorkout.get(workoutId), originalWorkout);
assert.deepEqual(workoutSets.all(workoutId), originalSets);
assert.deepEqual(workoutSets.all(repeatedId), repeatedSets);

const editableSet = ({ id, weight, reps, completed }) => ({ id, weight, reps, completed });
const draftEdit = { name: '编辑草稿', note: '', sets: repeatedSets.map(set => ({ ...editableSet(set), completed: 1 })) };
await assert.rejects(editFinishedWorkout(db, repeatedId, draftEdit), /已结束/);
assert.deepEqual(findWorkout.get(repeatedId), repeatedWorkout);
assert.deepEqual(workoutSets.all(repeatedId), repeatedSets);

const legacySetId = originalSets.find(set => set.sortOrder === 0 && set.setNumber === 3).id;
native.prepare('UPDATE workout_sets SET weight = 2100, reps = 1200 WHERE id = ?').run(legacySetId);
const storedSets = workoutSets.all(workoutId);
const edit = {
  name: '  修正的训练  ', note: '  修正后的笔记  ',
  sets: storedSets.map(set => {
    const editable = editableSet(set);
    if (set.sortOrder === 0 && set.setNumber === 1) return { ...editable, completed: 0 };
    if (set.sortOrder === 0 && set.setNumber === 2) return { ...editable, completed: 1, reps: 42 };
    if (set.sortOrder === 1 && set.completed) return { ...editable, weight: 23.5, reps: 9 };
    return editable;
  }),
};
await assert.rejects(editFinishedWorkout(db, 'missing-workout', edit), /已结束/);
await assert.rejects(editFinishedWorkout(db, workoutId, { ...edit, name: ' ' }), /训练名称/);
await assert.rejects(editFinishedWorkout(db, workoutId, { ...edit, sets: edit.sets.slice(1) }), /已变更/);
for (const [invalidSet, error] of [
  [{ id: edit.sets[1].id }, /已变更/],
  [{ id: repeatedSets[0].id }, /已变更/],
  [{ weight: Number.NaN }, /重量/],
  [{ weight: 2001 }, /重量/],
  [{ reps: 0.5 }, /整数/],
  [{ reps: 1001 }, /整数/],
  [{ completed: 2 }, /完成状态/],
  [{ completed: 1, reps: 0 }, /大于 0/],
]) {
  await assert.rejects(editFinishedWorkout(db, workoutId, { ...edit, sets: [{ ...edit.sets[0], ...invalidSet }, ...edit.sets.slice(1)] }), error);
}
await assert.rejects(editFinishedWorkout(db, workoutId, { ...edit, sets: edit.sets.map(set => ({ ...set, completed: 0 })) }), /至少保留/);
native.exec(`CREATE TRIGGER fail_edit BEFORE UPDATE ON workout_sets WHEN NEW.sortOrder = 1 BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);
await assert.rejects(editFinishedWorkout(db, workoutId, edit), /forced failure/);
assert.deepEqual(findWorkout.get(workoutId), originalWorkout, 'Failed edit must roll back metadata');
assert.deepEqual(workoutSets.all(workoutId), storedSets, 'Failed edit must roll back earlier sets');
native.exec('DROP TRIGGER fail_edit');
await editFinishedWorkout(db, workoutId, edit);
assert.deepEqual({ ...findWorkout.get(workoutId) }, { ...originalWorkout, name: '修正的训练', note: '修正后的笔记' });
assert.deepEqual(workoutSets.all(workoutId).map(set => ({ ...set })), storedSets.map((set, index) => ({ ...set, ...edit.sets[index] })));

native.prepare('DELETE FROM workouts WHERE id = ?').run(repeatedId);
await assert.rejects(startWorkoutFromPlan(db, 'missing-plan'), /没有找到/);
const sprintWorkout = await startWorkoutFromPlan(db, 'template:sprint-strength:a');
assert.ok(native.prepare('SELECT * FROM workout_sets WHERE workoutId = ?').all(sprintWorkout).some(set => set.unit === 'reps' && set.restSeconds === 180));
native.prepare('UPDATE workouts SET endedAt = ? WHERE id = ?').run('2026-10-04', sprintWorkout);
const breathWorkout = await startWorkoutFromPlan(db, 'template:breathing-beginner:practice');
const breathSet = native.prepare('SELECT * FROM workout_sets WHERE workoutId = ?').get(breathWorkout);
assert.equal(breathSet.reps, 120);
assert.equal(breathSet.unit, 'seconds');
assert.equal(breathSet.restSeconds, 0);
assert.doesNotMatch(native.prepare('SELECT note FROM workouts WHERE id = ?').get(breathWorkout).note, /单侧|重量请/);
const totalItems = items().length;
for (const program of trainingPrograms) assert.equal(await importPlanTemplate(db, program.id), 0);
assert.equal(items().length, totalItems);

const ppl = trainingPrograms.find(program => program.id === 'ppl');
const editedId = templatePlanId(ppl.id, ppl.days[0].id);
native.prepare('UPDATE plans SET name = ? WHERE id = ?').run('我的推日', editedId);
native.prepare('UPDATE plan_items SET weight = 25 WHERE planId = ?').run(editedId);
const editedItems = items().filter(item => item.planId === editedId);
const removedId = templatePlanId(ppl.id, ppl.days[1].id);
native.prepare('DELETE FROM plans WHERE id = ?').run(removedId);
assert.equal(await importPlanTemplate(db, ppl.id), 1);
assert.equal(plans().find(plan => plan.id === editedId).name, '我的推日');
assert.deepEqual(items().filter(item => item.planId === editedId), editedItems);
assert.equal(plans().length, 72);
await assert.rejects(importPlanTemplate(db, 'unknown'), /没有找到/);

// The calendar accepts several plans per day, and retrying one pair is safe.
const scheduledDay = '2026-11-09';
const nextScheduledDay = '2026-11-10';
assert.deepEqual(await readTrainingSchedule(db), []);
await insertScheduledTraining(db, nextScheduledDay, hiitId);
await insertScheduledTraining(db, scheduledDay, hiitId);
await insertScheduledTraining(db, scheduledDay, editedId);
await insertScheduledTraining(db, scheduledDay, hiitId);
const scheduleEntries = [editedId, hiitId].sort().map(planId => ({ day: scheduledDay, planId }));
scheduleEntries.push({ day: nextScheduledDay, planId: hiitId });
const scheduleRows = async sourceDb => (await readTrainingSchedule(sourceDb)).map(entry => ({ ...entry }));
assert.deepEqual(await scheduleRows(db), scheduleEntries);
await assert.rejects(insertScheduledTraining(db, '2026-02-29', hiitId), /有效的训练日期/);
await assert.rejects(removeScheduledTraining(db, '2026-11-9', hiitId), /有效的训练日期/);
native.exec('PRAGMA foreign_keys = OFF');
await assert.rejects(insertScheduledTraining(db, scheduledDay, 'missing-plan'), /没有找到/);
native.exec('PRAGMA foreign_keys = ON');
await removeScheduledTraining(db, scheduledDay, editedId);
await removeScheduledTraining(db, scheduledDay, editedId);
assert.deepEqual(await scheduleRows(db), scheduleEntries.filter(entry => entry.planId !== editedId));
await insertScheduledTraining(db, scheduledDay, editedId);
native.prepare('INSERT INTO plans VALUES (?, ?, ?, ?)').run('schedule-delete', '临时计划', '', '2026-11-04');
await insertScheduledTraining(db, scheduledDay, 'schedule-delete');
await insertScheduledTraining(db, nextScheduledDay, 'schedule-delete');
await writePlanFavorite(db, 'schedule-delete', true);
native.prepare('DELETE FROM plans WHERE id = ?').run('schedule-delete');
assert.deepEqual(await scheduleRows(db), scheduleEntries, 'Deleting a plan only clears its scheduled days');
assert.deepEqual(await readFavoritePlanIds(db), [], 'Deleting a plan clears its favorite status');

// Favorites use plan IDs and keep repeated explicit add/remove operations idempotent.
await writePlanFavorite(db, hiitId, true);
await writePlanFavorite(db, hiitId, true);
await writePlanFavorite(db, editedId, true);
const favoritePlanIds = [editedId, hiitId].sort();
assert.deepEqual(await readFavoritePlanIds(db), favoritePlanIds);
await writePlanFavorite(db, editedId, false);
await writePlanFavorite(db, editedId, false);
assert.deepEqual(await readFavoritePlanIds(db), [hiitId]);
await writePlanFavorite(db, editedId, true);
native.exec('PRAGMA foreign_keys = OFF');
await assert.rejects(writePlanFavorite(db, 'missing-plan', true), /没有找到/);
await assert.rejects(writePlanFavorite(db, 'missing-plan', false), /没有找到/);
native.exec('PRAGMA foreign_keys = ON');
await assert.rejects(writePlanFavorite(db, hiitId, 'true'), /收藏状态/);
assert.deepEqual(await readFavoritePlanIds(db), favoritePlanIds);

// Backup export/import: full round-trip fidelity, validation errors and atomic rollback.
const { exportBackup, parseBackup, importBackup, BACKUP_VERSION } = loadSource(path.join(root, 'src/lib/backup.ts'));
native.prepare('INSERT INTO body_entries VALUES (?, ?, ?, ?)').run('body-1', '2026-10-20', 72.5, 18);
native.prepare('INSERT INTO food_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('food-1', '2026-10-20', '午餐', '鸡胸肉', '150g', 248, 46, 0, 5);
assert.equal(await readWeeklyGoal(db), 0);
await writeWeeklyGoal(db, 4);
for (const invalid of [-1, 8, 2.5, '4', Infinity, NaN]) {
  await assert.rejects(writeWeeklyGoal(db, invalid), /每周训练目标/);
}
const backup = await exportBackup(db);
assert.equal(backup.app, 'lianji');
assert.equal(backup.version, BACKUP_VERSION);
assert.equal(backup.weeklyGoal, 4);
assert.deepEqual(backup.schedule.map(entry => ({ ...entry })), scheduleEntries);
assert.deepEqual(backup.favoritePlanIds, favoritePlanIds);
assert.equal(backup.tables.plans.length, 72);
assert.equal(backup.tables.body_entries.length, 1);
assert.equal(backup.tables.food_entries.length, 1);
const backupText = JSON.stringify(backup);
const restored = database();
await migrate(restored.db);
// The Expo restore transaction uses a connection without the migration's FK setting.
restored.native.exec('PRAGMA foreign_keys = OFF');
await importBackup(restored.db, parseBackup(backupText));
assert.equal(await readWeeklyGoal(restored.db), 4);
assert.deepEqual(await scheduleRows(restored.db), scheduleEntries);
assert.deepEqual(await readFavoritePlanIds(restored.db), favoritePlanIds);
for (const table of ['exercises', 'plans', 'plan_items', 'workouts', 'workout_sets', 'body_entries', 'food_entries']) {
  assert.deepEqual(restored.native.prepare(`SELECT * FROM ${table} ORDER BY id`).all(), native.prepare(`SELECT * FROM ${table} ORDER BY id`).all(), `round-trip mismatch in ${table}`);
}
assert.throws(() => parseBackup('not json'), /JSON/);
assert.throws(() => parseBackup(JSON.stringify({ app: 'other', version: 1, tables: {} })), /练迹/);
assert.throws(() => parseBackup(JSON.stringify({ ...backup, version: BACKUP_VERSION + 1 })), /不兼容/);
assert.throws(() => parseBackup(JSON.stringify({ ...backup, tables: { ...backup.tables, plans: null } })), /缺少/);
assert.throws(() => parseBackup(JSON.stringify({ ...backup, tables: { ...backup.tables, plans: [{ name: '无 id' }] } })), /损坏/);
for (const weeklyGoal of [-1, 8, 2.5, '4', null, false]) {
  assert.throws(() => parseBackup(JSON.stringify({ ...backup, weeklyGoal })), /每周训练目标/);
}
for (const invalidSchedule of [null, {}, [null], [{ day: '2026-02-29', planId: hiitId }], [{ day: scheduledDay, planId: 'missing-plan' }]]) {
  const invalid = { ...backup, schedule: invalidSchedule };
  assert.throws(() => parseBackup(JSON.stringify(invalid)), /训练日程/);
  await assert.rejects(importBackup(restored.db, invalid), /训练日程/);
}
const duplicateSchedule = { ...backup, schedule: [scheduleEntries[0], scheduleEntries[0]] };
assert.throws(() => parseBackup(JSON.stringify(duplicateSchedule)), /重复/);
await assert.rejects(importBackup(restored.db, duplicateSchedule), /重复/);
assert.deepEqual(await scheduleRows(restored.db), scheduleEntries);
for (const invalidFavoriteIds of [null, {}, [null], [''], [23], ['missing-plan'], [hiitId, hiitId]]) {
  const invalid = { ...backup, favoritePlanIds: invalidFavoriteIds };
  assert.throws(() => parseBackup(JSON.stringify(invalid)), /收藏计划/);
  await assert.rejects(importBackup(restored.db, invalid), /收藏计划/);
}
assert.deepEqual(await readFavoritePlanIds(restored.db), favoritePlanIds);
const oldBackup = { ...backup };
delete oldBackup.weeklyGoal;
delete oldBackup.schedule;
delete oldBackup.favoritePlanIds;
await writeWeeklyGoal(restored.db, 7);
restored.native.prepare('DELETE FROM food_entries').run();
await importBackup(restored.db, parseBackup(JSON.stringify(oldBackup)));
assert.equal(await readWeeklyGoal(restored.db), 7, 'Old backups preserve the current goal');
assert.deepEqual(await scheduleRows(restored.db), [], 'Old backups clear schedules tied to the replaced plans');
assert.deepEqual(await readFavoritePlanIds(restored.db), [], 'Old backups clear favorites tied to the replaced plans');
assert.equal(restored.native.prepare('SELECT COUNT(*) AS count FROM food_entries').get().count, 1);
await importBackup(restored.db, parseBackup(JSON.stringify({ ...backup, weeklyGoal: 0 })));
assert.equal(await readWeeklyGoal(restored.db), 0, 'An explicit zero disables the goal');
assert.deepEqual(await readFavoritePlanIds(restored.db), favoritePlanIds);
await importBackup(restored.db, parseBackup(JSON.stringify({ ...backup, favoritePlanIds: [] })));
assert.deepEqual(await readFavoritePlanIds(restored.db), [], 'An explicit empty array clears favorites');
const appleBackup = {
  app: 'lianji', version: 1, exportedAt: '2026-11-06T02:13:00.000Z', weeklyGoal: 0,
  schedule: [{ day: '2026-11-06', planId: 'plan-a' }],
  favoritePlanIds: ['plan-a'],
  tables: {
    exercises: [
      { id: 'ex-a', name: '杠铃卧推', muscle: '胸', equipment: '杠铃', isCustom: 0 },
      { id: 'ex-b', name: '自定义', muscle: '胸', equipment: '哑铃', isCustom: 1 },
    ],
    plans: [{ id: 'plan-a', name: '推日', note: '', createdAt: '2026-11-01T00:00:00.000Z' }],
    plan_items: [{ id: 'item-a', planId: 'plan-a', exerciseId: 'ex-a', sortOrder: 0, sets: 3, reps: 8, weight: 40, unit: 'reps', restSeconds: 90 }],
    workouts: [{ id: 'wo-a', planId: null, name: '自由训练', startedAt: '2026-11-06T01:00:00.000Z', endedAt: '2026-11-06T02:00:00.000Z', note: '' }],
    workout_sets: [{ id: 'set-a', workoutId: 'wo-a', exerciseId: 'ex-a', sortOrder: 0, setNumber: 1, weight: 40, reps: 8, completed: 1, unit: 'reps', restSeconds: 90 }],
    body_entries: [{ id: 'body-a', recordedAt: '2026-11-06T00:00:00.000Z', weight: 70, bodyFat: null }],
    food_entries: [{ id: 'food-a', loggedAt: '2026-11-06T00:30:00.000Z', meal: '早餐', name: '鸡蛋', portion: '2个', calories: 140, protein: 12, carbs: 1, fat: 10 }],
  },
};
await importBackup(restored.db, parseBackup(JSON.stringify(appleBackup)));
assert.equal(await readWeeklyGoal(restored.db), 0);
assert.deepEqual(await scheduleRows(restored.db), [{ day: '2026-11-06', planId: 'plan-a' }]);
assert.deepEqual(await readFavoritePlanIds(restored.db), ['plan-a']);
assert.deepEqual((await exportBackup(restored.db)).favoritePlanIds, ['plan-a'], 'native favorites survive mobile restore and re-export');
assert.equal(restored.native.prepare('SELECT planId FROM workouts WHERE id = ?').get('wo-a').planId, null);
assert.equal(restored.native.prepare('SELECT bodyFat FROM body_entries WHERE id = ?').get('body-a').bodyFat, null);
assert.equal(restored.native.prepare('SELECT isCustom FROM exercises WHERE id = ?').get('ex-b').isCustom, 1);
restored.native.close();
const rollback = database();
await migrate(rollback.db);
await writeWeeklyGoal(rollback.db, 2);
const originalSchedule = { day: scheduledDay, planId: rollback.native.prepare('SELECT id FROM plans LIMIT 1').get().id };
await insertScheduledTraining(rollback.db, originalSchedule.day, originalSchedule.planId);
await writePlanFavorite(rollback.db, originalSchedule.planId, true);
rollback.native.exec('PRAGMA foreign_keys = OFF');
rollback.native.exec(`CREATE TRIGGER fail_backup_body BEFORE INSERT ON body_entries BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);
await assert.rejects(importBackup(rollback.db, parseBackup(backupText)), /forced failure/);
assert.equal(await readWeeklyGoal(rollback.db), 2, 'Failed import must roll back the goal');
assert.deepEqual(await scheduleRows(rollback.db), [originalSchedule], 'Failed import must roll back schedule replacement');
assert.deepEqual(await readFavoritePlanIds(rollback.db), [originalSchedule.planId], 'Failed import must roll back favorites');
assert.equal(rollback.native.prepare('SELECT COUNT(*) AS count FROM plans').get().count, 3, 'failed import must roll back to the original data');
assert.equal(rollback.native.prepare('SELECT COUNT(*) AS count FROM exercises').get().count, 55);
assert.equal(rollback.native.prepare('SELECT COUNT(*) AS count FROM body_entries').get().count, 0);
rollback.native.close();
native.close();

// A failure after the first day was inserted must roll back the complete program.
const failure = database();
await migrate(failure.db);
const before = failure.native.prepare('SELECT COUNT(*) AS count FROM plan_items').get().count;
failure.native.exec(`CREATE TRIGGER fail_second_day BEFORE INSERT ON plans
  WHEN NEW.id = 'template:three-way:back' BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);
await assert.rejects(importPlanTemplate(failure.db, 'three-way'), /forced failure/);
assert.equal(failure.native.prepare('SELECT COUNT(*) AS count FROM plans').get().count, 3);
assert.equal(failure.native.prepare('SELECT COUNT(*) AS count FROM plan_items').get().count, before);
failure.native.exec('DROP TRIGGER fail_second_day');
const missing = failure.native.prepare("SELECT id FROM exercises WHERE name = '卷腹'").get();
failure.native.prepare('DELETE FROM exercises WHERE id = ?').run(missing.id);
await assert.rejects(importPlanTemplate(failure.db, 'full-body'), /动作库缺少/);
assert.equal(failure.native.prepare('SELECT COUNT(*) AS count FROM plans').get().count, 3);
assert.equal(failure.native.prepare('SELECT COUNT(*) AS count FROM plan_items').get().count, before);
failure.native.close();
// Upgrade a legacy database without touching plans, workouts or same-name custom exercises.
const legacy = database();
await migrate(legacy.db);
const canonicalItems = legacy.native.prepare('SELECT * FROM plan_items ORDER BY id').all();
// Reproduce an actual v1.0.2 database: no user_version, generated exercise IDs, none of the later tables or columns.
legacy.native.exec('PRAGMA foreign_keys = OFF');
legacy.native.exec('DROP TABLE training_preferences; DROP TABLE training_schedule; DROP TABLE plan_favorites; DROP TABLE app_settings; DROP TABLE backup_snapshots; DROP INDEX idx_workout_sets_exercise');
legacy.native.exec("DELETE FROM exercises WHERE id LIKE 'builtin:%'");
for (const { id } of legacy.native.prepare('SELECT id FROM exercises').all()) {
  legacy.native.prepare('UPDATE exercises SET id = ? WHERE id = ?').run(`generated-${id}`, id);
  legacy.native.prepare('UPDATE plan_items SET exerciseId = ? WHERE exerciseId = ?').run(`generated-${id}`, id);
}
legacy.native.exec('ALTER TABLE workout_sets DROP COLUMN kind; ALTER TABLE workout_sets DROP COLUMN rpe; ALTER TABLE workout_sets DROP COLUMN targetReps;');
for (const table of ['plan_items', 'workout_sets']) {
  legacy.native.exec(`ALTER TABLE ${table} DROP COLUMN unit; ALTER TABLE ${table} DROP COLUMN restSeconds;`);
}
legacy.native.exec('PRAGMA user_version = 0; PRAGMA foreign_keys = ON');
legacy.native.prepare('INSERT INTO exercises VALUES (?, ?, ?, ?, 1)').run('custom-squat', '自重深蹲', '腿', '自定义');
legacy.native.prepare('INSERT INTO exercises VALUES (?, ?, ?, ?, 1)').run('custom-bench', '杠铃卧推', '胸', '自定义');
legacy.native.prepare('UPDATE plans SET name = ? WHERE rowid = (SELECT MIN(rowid) FROM plans)').run('已编辑计划');
legacy.native.prepare('INSERT INTO workouts VALUES (?, NULL, ?, ?, ?, ?)').run('saved-workout', '保留训练', '2026-10-01', '2026-10-01', '我的笔记');
legacy.native.prepare('INSERT INTO workout_sets VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('saved-set', 'saved-workout', 'generated-barbell_bench', 0, 1, 20, 7, 1);
legacy.native.prepare('INSERT INTO workout_sets VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('custom-set', 'saved-workout', 'custom-bench', 1, 1, 30, 5, 1);
const savedSet = legacy.native.prepare('SELECT * FROM workout_sets WHERE id = ?').get('saved-set');
const savedPlans = legacy.native.prepare('SELECT * FROM plans ORDER BY id').all();
const savedWorkouts = legacy.native.prepare('SELECT * FROM workouts ORDER BY id').all();
await migrate(legacy.db);
assert.equal(legacy.native.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
assert.equal(legacy.native.prepare("SELECT COUNT(*) AS count FROM exercises WHERE id LIKE 'generated-%'").get().count, 0, 'generated built-in IDs become the shared IDs');
assert.equal(legacy.native.prepare('SELECT exerciseId FROM workout_sets WHERE id = ?').get('custom-set').exerciseId, 'custom-bench', 'same-name custom exercises keep their ID');
assert.equal(await readWeeklyGoal(legacy.db), 0);
assert.deepEqual(await scheduleRows(legacy.db), []);
assert.deepEqual(await readFavoritePlanIds(legacy.db), []);
await insertScheduledTraining(legacy.db, scheduledDay, savedPlans[0].id);
await writePlanFavorite(legacy.db, savedPlans[0].id, true);
await writeWeeklyGoal(legacy.db, 5);
await migrate(legacy.db);
assert.equal(await readWeeklyGoal(legacy.db), 5);
assert.deepEqual(await scheduleRows(legacy.db), [{ day: scheduledDay, planId: savedPlans[0].id }]);
assert.deepEqual(await readFavoritePlanIds(legacy.db), [savedPlans[0].id]);
assert.equal(legacy.native.prepare('SELECT COUNT(*) AS count FROM exercises WHERE isCustom = 0').get().count, 55);
assert.equal(legacy.native.prepare('SELECT COUNT(*) AS count FROM exercises WHERE isCustom = 1').get().count, 2);
assert.deepEqual(legacy.native.prepare('SELECT * FROM plans ORDER BY id').all(), savedPlans);
const legacyItems = legacy.native.prepare('SELECT * FROM plan_items ORDER BY id').all();
assert.deepEqual(legacyItems.map(({ unit, restSeconds, ...original }) => original), canonicalItems.map(({ unit, restSeconds, ...original }) => original));
assert.ok(legacyItems.every(item => item.unit === 'reps' && item.restSeconds === 90));
const { unit, restSeconds, kind, rpe, targetReps, ...preservedSet } = legacy.native.prepare('SELECT * FROM workout_sets WHERE id = ?').get('saved-set');
assert.equal(targetReps, null);
assert.deepEqual(preservedSet, { ...savedSet, exerciseId: 'barbell_bench' });
assert.equal(unit, 'reps'); assert.equal(restSeconds, 90); assert.equal(kind, 'working'); assert.equal(rpe, null);
assert.deepEqual(legacy.native.prepare('SELECT * FROM workouts ORDER BY id').all(), savedWorkouts);
for (const id of ['home-dumbbell', 'home-bodyweight']) {
  const program = trainingPrograms.find(p => p.id === id);
  for (const day of program.days) for (const item of day.exercises) {
    const exercise = legacy.native.prepare('SELECT * FROM exercises WHERE name = ? AND isCustom = 0').get(item.name);
    assert.ok(id === 'home-bodyweight' ? exercise.equipment === '自重' : ['自重', '哑铃'].includes(exercise.equipment));
  }
  assert.equal(await importPlanTemplate(legacy.db, id), 2);
}
assert.ok(legacy.native.prepare("SELECT e.isCustom FROM plan_items i JOIN exercises e ON e.id = i.exerciseId WHERE i.planId = 'template:home-bodyweight:a' AND e.name = '自重深蹲'").get().isCustom === 0);
legacy.native.close();

// Progress uses saved sessions, completed sets, stable exercise IDs and the original unit.
const { buildTrainingProgress, buildWeeklyTrainingActivity, localDayKey, workoutMilestones } = loadSource(path.join(root, 'src/lib/training-progress.ts'));
const loggedWorkout = (id, day, finished = true) => ({
  id, startedAt: new Date(2026, 10, day, 23, 45).toISOString(),
  endedAt: finished ? new Date(2026, 10, day + 1, 0, 15).toISOString() : null,
});
const earlier = loggedWorkout('earlier', 1);
const current = loggedWorkout('current', 2);
const draft = loggedWorkout('draft', 3, false);
const empty = loggedWorkout('empty', 4);
const loggedSet = (workout, exerciseId, weight, reps, unit, completed = 1) => ({
  workoutId: workout.id, exerciseId, weight, reps, unit, completed,
});
{
  const { buildWorkoutCard } = loadSource(path.join(root, 'src/lib/workout-card.ts'));
  const session = { ...loggedWorkout('card', 2), name: '合成私人名称', note: '合成私人笔记' };
  const catalog = Array.from({ length: 7 }, (_, i) => ({ id: String(i), name: `合成动作${i}` }));
  const working = catalog.map((exercise, i) => ({ ...loggedSet(session, exercise.id, i === 0 ? 40 : 0, 10), sortOrder: i, setNumber: 1 }));
  const timed = { ...loggedSet(session, '1', 100, 45, 'seconds'), sortOrder: 1, setNumber: 2 };
  const excluded = [{ ...working[0], kind: 'warmup' }, { ...working[0], completed: 0 }, { ...working[0], workoutId: 'other' }];
  const sets = [timed, ...excluded, ...working.slice().reverse()];
  const basic = { showName: false, showExercises: false };
  const compact = buildWorkoutCard(session, sets, catalog, 'kg', basic);
  assert.deepEqual(compact, { title: '训练回顾', day: '2026-11-02', duration: '30 分钟', workingSets: 8, volume: '400 kg × 次',
    timedSeconds: 45, exerciseCount: 7, rows: [], omitted: 0 });
  assert.ok(!JSON.stringify(compact).includes('合成'));
  const withRows = buildWorkoutCard(session, sets, catalog, 'lb', { ...basic, showExercises: true });
  assert.equal(withRows.volume, '882 lb × 次');
  assert.equal(withRows.title, '训练回顾');
  assert.deepEqual(withRows.rows.map(r => r.name), catalog.slice(0, 5).map(e => e.name));
  assert.deepEqual(withRows.rows[1], { name: '合成动作1', sets: 2, reps: 10, seconds: 45 });
  assert.equal(withRows.omitted, 2);
  const named = buildWorkoutCard(session, [working[0]], [], 'kg', { showName: true, showExercises: true });
  assert.equal(named.title, session.name);
  assert.equal(named.rows[0].name, '未知动作');
  assert.ok(!JSON.stringify(named).includes(session.note));
  assert.equal(buildWorkoutCard(session, excluded, catalog, 'kg', basic), null);
  assert.equal(buildWorkoutCard({ ...session, endedAt: null }, sets, catalog, 'kg', basic), null);
  console.log('Passed: workout card privacy options, duration across midnight, working-set metrics, kg/lb, timed and legacy sets, ordered exercise summary and missing exercises.');
}
{
  const { buildMuscleReview } = loadSource(path.join(root, 'src/lib/weekly-muscle-review.ts'));
  const today = new Date('2027-01-05T12:00:00'); // Tuesday, comparing just two local calendar days.
  const session = (id, date) => ({ id, name: id, startedAt: date + 'T23:45:00', endedAt: new Date(new Date(date + 'T23:45:00').getTime() + 1800000).toISOString() });
  const monday = session('late', '2027-01-04');
  const another = session('second', '2027-01-04');
  const lastTuesday = session('old', '2026-12-29');
  const lastWednesday = session('later-in-old-week', '2026-12-30');
  const nextDay = session('future', '2027-01-06');
  const active = { ...monday, id: 'active', endedAt: null };
  const workouts = [monday, another, lastTuesday, lastWednesday, active, nextDay];
  const exercises = [{ id: 'bench', name: '同名动作', muscle: '胸' }, { id: 'custom', name: '同名动作', muscle: '核心' }];
  const sets = [
    loggedSet(monday, 'bench', 40, 10), loggedSet(another, 'bench', 0, 8),
    loggedSet(monday, 'custom', 50, 25, 'seconds'), loggedSet(monday, 'custom', 0, 6),
    loggedSet(lastTuesday, 'bench', 35, 8), loggedSet(lastTuesday, 'missing', 0, 5),
    loggedSet(lastWednesday, 'bench', 80, 5), loggedSet(nextDay, 'bench', 70, 8),
    { ...loggedSet(monday, 'bench', 80, 5), kind: 'warmup' }, loggedSet(active, 'bench', 90, 12),
    loggedSet(monday, 'bench', 60, 5, 'reps', 0), loggedSet(monday, 'bench', 60, 0),
  ];
  const { sessions } = buildTrainingProgress(workouts, sets);
  const report = buildMuscleReview(sessions, sets, exercises, today, today);
  assert.deepEqual([report.start, report.end, report.previousStart, report.previousEnd], ['2027-01-04', '2027-01-05', '2026-12-28', '2026-12-29']);
  assert.deepEqual(report.counts, { current: 4, previous: 2 });
  const chest = report.rows.find(row => row.muscle === '胸');
  assert.equal(chest.current.sources.size, 2, 'same-day sessions retain separate links');
  assert.equal(chest.previous.count, 1);
  assert.deepEqual(chest.current.sources.get('late').exercises.get('bench'), { name: '同名动作', sets: 1, reps: 10, volume: 400, seconds: 0 });
  const core = report.rows.find(row => row.muscle === '核心');
  assert.deepEqual(core.current.sources.get('late').exercises.get('custom'), { name: '同名动作', sets: 2, reps: 6, volume: 0, seconds: 25 });
  assert.equal(report.rows.find(row => row.muscle === '未分类').previous.count, 1);
  const older = buildMuscleReview(sessions, sets, exercises, new Date('2026-12-29T12:00:00'), today);
  assert.deepEqual([older.start, older.end, older.hasEarlier, older.counts.current], ['2026-12-28', '2027-01-03', false, 3]);
  const afterEdit = sets.filter(s => s.workoutId !== monday.id);
  assert.equal(buildMuscleReview(sessions, afterEdit, exercises, today, today).counts.current, 1);
  assert.deepEqual(buildMuscleReview([], [], exercises, today, today).rows, []);
  const dst = buildMuscleReview([], [], [], new Date(2026, 2, 9), new Date(2026, 2, 11));
  assert.deepEqual([dst.start, dst.end, dst.previousStart, dst.previousEnd], ['2026-03-09', '2026-03-11', '2026-03-02', '2026-03-04']);
  console.log('Passed: weekly muscle comparison, partial and cross-year weeks, source sessions, mixed units, warm-up and unfinished exclusions, custom exercises and changed history.');
}
const loggedSets = [
  loggedSet(earlier, 'press', 40, 8),
  loggedSet(earlier, 'timed', 15, 30, 'seconds'),
  loggedSet(current, 'press', 45, 7, 'reps'),
  loggedSet(current, 'press', 45, 8, 'reps'),
  loggedSet(current, 'press', 30, 12, 'reps'),
  loggedSet(current, 'press', 100, 100, 'reps', 0),
  loggedSet(current, 'timed', 25, 50, 'seconds'),
  loggedSet(current, 'custom-press', 0, 16, 'reps'),
  loggedSet(draft, 'press', 200, 30, 'reps'),
];
const { sessions, byExercise } = buildTrainingProgress([current, draft, empty, earlier], loggedSets);
assert.deepEqual(sessions.map(session => session.workout.id), ['empty', 'current', 'earlier']);
assert.equal(sessions[1].day, '2026-11-02', 'a session belongs to its local start date');
assert.equal(sessions[0].completedSets, 0);
assert.equal(sessions[1].completedSets, 5);
assert.equal(sessions[1].exerciseCount, 3);
assert.equal(sessions[1].volume, 1035);
assert.equal(sessions[1].timedSeconds, 50);
assert.equal(byExercise.get('press').best.weight.weight, 45);
assert.equal(byExercise.get('press').best.weight.weightReps, 8);
assert.equal(byExercise.get('press').best.reps.reps, 12);
assert.equal(byExercise.get('timed').best.seconds.seconds, 50);
assert.equal(byExercise.get('timed').best.reps, undefined);
assert.equal(byExercise.get('custom-press').best.weight, undefined);
assert.equal(byExercise.get('custom-press').best.reps.reps, 16);
assert.deepEqual(workoutMilestones(current, byExercise).map(({ metric, value, previous }) => [metric, value, previous]), [
  ['weight', 45, 40], ['reps', 12, 8], ['seconds', 50, 30], ['reps', 16, 0],
]);
assert.deepEqual(workoutMilestones(draft, byExercise), []);
const tied = loggedWorkout('tied', 5);
const tiedProgress = buildTrainingProgress([earlier, tied], [...loggedSets, loggedSet(tied, 'press', 40, 8)]);
assert.deepEqual(workoutMilestones(tied, tiedProgress.byExercise), [], 'equal scores do not create new records');

// History search combines a saved workout's name, note and completed exercise names.
const { historyExerciseIndex, filterHistorySessions } = loadSource(path.join(root, 'src/lib/history-search.ts'));
const searchWorkouts = [
  { ...earlier, name: '早晨训练', note: 'RPE 7' },
  { ...current, name: 'Push Day', note: '肩部状态良好' },
  { ...draft, name: '未保存', note: '' },
  { ...empty, name: '空记录', note: '' },
];
const searchSets = [...loggedSets,
  loggedSet(current, 'unused', 20, 8, 'reps', 0),
  loggedSet(current, 'warmup', 10, 5, 'reps', 1),
  loggedSet(current, 'missing-id', 0, 0, 'reps', 1),
];
const searchSessions = buildTrainingProgress(searchWorkouts, searchSets).sessions;
const exerciseIndex = historyExerciseIndex(searchSets.map(set => set.exerciseId === 'warmup' ? { ...set, kind: 'warmup' } : set), [
  { id: 'press', name: '卧推' }, { id: 'timed', name: '平板支撑' },
  { id: 'custom-press', name: '自定义俯卧撑' }, { id: 'unused', name: '未完成动作' },
  { id: 'warmup', name: '热身动作' },
]);
const findHistory = (query, scoped = searchSessions) => filterHistorySessions(scoped, query, exerciseIndex).map(session => session.workout.id);
assert.equal(filterHistorySessions(searchSessions, ' 　', exerciseIndex), searchSessions);
assert.deepEqual(findHistory('ＰＵＳＨ 卧推'), ['current']);
assert.deepEqual(findHistory('rpe'), ['earlier']);
assert.deepEqual(findHistory('肩部 良好'), ['current']);
assert.deepEqual(findHistory('平板'), ['current', 'earlier']);
assert.deepEqual(findHistory('自定义俯卧撑'), ['current']);
assert.deepEqual(findHistory('热身动作'), ['current']);
assert.deepEqual(findHistory('未完成动作'), []);
assert.deepEqual(findHistory('未保存'), []);
assert.deepEqual(findHistory('卧推', searchSessions.filter(session => session.day === '2026-11-01')), ['earlier']);
assert.deepEqual(searchSessions.map(session => session.workout.id), ['empty', 'current', 'earlier']);
assert.equal(exerciseIndex.get('current').size, 4);

// The goal counts distinct local training days across Sunday/Monday and month boundaries.
const secondMonday = loggedWorkout('second-monday', 2);
const weeklySessions = buildTrainingProgress(
  [earlier, current, draft, empty, tied, secondMonday],
  [...loggedSets, loggedSet(tied, 'press', 40, 8), loggedSet(secondMonday, 'press', 25, 7)],
).sessions;
const mondayActivity = buildWeeklyTrainingActivity(weeklySessions, new Date(2026, 10, 2, 20));
assert.deepEqual(mondayActivity.map(week => localDayKey(week.start)), ['2026-11-02', '2026-10-26', '2026-10-19', '2026-10-12']);
assert.deepEqual(mondayActivity.map(week => week.count), [1, 1, 0, 0], 'same-day sessions count once and future dates are excluded');
assert.equal(mondayActivity[0].days[0].today, true);
assert.equal(mondayActivity[1].days[6].trained, true);
assert.deepEqual(buildWeeklyTrainingActivity(weeklySessions, new Date(2026, 10, 8, 20)).map(week => week.count), [2, 1, 0, 0], 'unfinished and empty workouts do not count');
const newYear = buildWeeklyTrainingActivity([], new Date(2027, 0, 1, 12));
assert.equal(localDayKey(newYear[0].start), '2026-12-28');
assert.equal(newYear[0].days.find(day => day.today)?.key, '2027-01-01');

// Arrangements use the local start date and stable plan ID of a saved workout with a completed group.
const { completedScheduleKeys, isScheduleDay, parseScheduleDay, scheduleStatus } = loadSource(path.join(root, 'src/lib/training-schedule.ts'));
assert.equal(isScheduleDay('2028-02-29'), true);
assert.equal(isScheduleDay('2026-02-29'), false);
assert.equal(isScheduleDay('2026-11-31'), false);
assert.equal(isScheduleDay('2026-11-2'), false);
assert.equal(isScheduleDay('0000-01-01'), false);
assert.equal(parseScheduleDay('2026-13-01'), null);
assert.equal(localDayKey(parseScheduleDay('0999-12-31')), '0999-12-31');
assert.equal(localDayKey(parseScheduleDay('2026-11-01')), '2026-11-01');

const scheduledWorkouts = [
  { ...loggedWorkout('planned', 2), planId: 'plan-a' },
  { ...loggedWorkout('pending', 2, false), planId: 'plan-b' },
  { ...loggedWorkout('unchecked', 2), planId: 'plan-c' },
  { ...loggedWorkout('free', 2), planId: null },
  { ...loggedWorkout('future', 4), planId: 'plan-a' },
];
const scheduleKeys = completedScheduleKeys(scheduledWorkouts, scheduledWorkouts.map(workout =>
  loggedSet(workout, 'press', 0, 10, 'reps', workout.id === 'unchecked' ? 0 : 1)));
const dateStatus = (day, planId) => scheduleStatus({ day, planId }, '2026-11-02', scheduleKeys);
assert.equal(dateStatus('2026-11-02', 'plan-a'), '已完成');
assert.equal(dateStatus('2026-11-02', 'plan-b'), '待训练');
assert.equal(dateStatus('2026-11-02', 'plan-c'), '待训练');
assert.equal(dateStatus('2026-11-01', 'plan-a'), '已错过');
assert.equal(dateStatus('2026-11-03', 'plan-a'), '已安排');
assert.equal(dateStatus('2026-11-04', 'plan-a'), '已安排', 'future local dates never show as done');

// A plan takes each exercise's latest completed target and counts groups with that unit.
const { draftPlanFromWorkout } = loadSource(path.join(root, 'src/lib/workout-plan.ts'));
const draftSet = (exerciseId, sortOrder, setNumber, weight, reps, unit, restSeconds, completed = 1) =>
  ({ exerciseId, sortOrder, setNumber, weight, reps, unit, restSeconds, completed });
const capped = Array.from({ length: 21 }, (_, index) =>
  draftSet('custom-press', 2, index + 1, 2100, 1200, undefined, 750));
assert.deepEqual(draftPlanFromWorkout([
  ...capped,
  draftSet('press', 0, 4, 200, 12, 'reps', 60, 0),
  draftSet('timed', 1, 3, 0, 75, 'seconds', 0),
  draftSet('press', 0, 2, 65.5, 6, 'reps', 120),
  draftSet('timed', 1, 1, 0, 40, 'seconds'),
  draftSet('timed', 1, 2, 0, 10, 'reps', 90),
  draftSet('press', 0, 1, 50, 8),
  draftSet('press', 0, 3, 90, 0, 'reps'),
  draftSet('unused', 3, 1, 0, 10, 'reps', 90, 0),
]), [
  { exerciseId: 'press', unit: 'reps', sets: 2, reps: 6, weight: 65.5, restSeconds: 120 },
  { exerciseId: 'timed', unit: 'seconds', sets: 2, reps: 75, weight: 0, restSeconds: 0 },
  { exerciseId: 'custom-press', unit: 'reps', sets: 20, reps: 1000, weight: 2000, restSeconds: 600 },
]);
assert.deepEqual(draftPlanFromWorkout([draftSet('press', 0, 1, 40, 8)]), [
  { exerciseId: 'press', unit: 'reps', sets: 1, reps: 8, weight: 40, restSeconds: 90 },
]);

// Comparison looks back from the source start, matching exercise/unit or stable plan ID.
const { findPreviousExerciseSets, findWorkoutComparison } = loadSource(path.join(root, 'src/lib/training-comparison.ts'));
const comparisonWorkout = (id, start, end, planId = 'plan-a', name = '训练') => ({
  id, name, planId, note: '', startedAt: `2026-11-15T${start}:00Z`, endedAt: end ? `2026-11-15T${end}:00Z` : null,
});
const sourceWorkout = comparisonWorkout('source', '10:00', '10:00');
const sourceDraft = { ...sourceWorkout, endedAt: null };
const previousPlanWorkout = comparisonWorkout('previous-plan', '08:00', '09:00', 'plan-a', '旧训练名称');
const equalBoundaryWorkout = comparisonWorkout('equal-boundary', '09:10', '10:00', 'plan-b');
const earlierFinishWorkout = comparisonWorkout('earlier-finish', '09:10', '09:55', 'plan-b');
const earlierStartWorkout = comparisonWorkout('earlier-start', '09:05', '09:59', 'plan-b');
const emptyPreviousWorkout = comparisonWorkout('empty-previous', '09:15', '09:45');
const overlapWorkout = comparisonWorkout('overlap', '09:45', '10:01');
const unfinishedWorkout = comparisonWorkout('unfinished', '09:50', null);
const invalidDateWorkout = { ...comparisonWorkout('invalid-date', '09:55', '09:59'), endedAt: 'invalid' };
const reversedDatesWorkout = comparisonWorkout('reversed-dates', '09:58', '09:56');
const comparisonWorkouts = [
  overlapWorkout, earlierStartWorkout, sourceWorkout, emptyPreviousWorkout, unfinishedWorkout,
  previousPlanWorkout, invalidDateWorkout, reversedDatesWorkout, earlierFinishWorkout, equalBoundaryWorkout,
];
const comparisonSet = (workout, exerciseId, setNumber, weight, reps, unit, completed = 1) => ({
  ...loggedSet(workout, exerciseId, weight, reps, unit, completed), id: `${workout.id}/${exerciseId}/${setNumber}`, sortOrder: 0, setNumber,
});
const eligibleReps = [
  comparisonSet(equalBoundaryWorkout, 'press', 3, 50, 7, 'reps'),
  comparisonSet(equalBoundaryWorkout, 'press', 1, 45, 9),
];
const eligibleTimed = comparisonSet(previousPlanWorkout, 'press', 2, 99, 45, 'seconds');
const comparisonSets = [
  comparisonSet(overlapWorkout, 'press', 1, 99, 99),
  comparisonSet(unfinishedWorkout, 'press', 1, 99, 99),
  comparisonSet(invalidDateWorkout, 'press', 1, 99, 99),
  comparisonSet(reversedDatesWorkout, 'press', 1, 99, 99),
  comparisonSet(earlierFinishWorkout, 'press', 1, 99, 99),
  comparisonSet(earlierFinishWorkout, 'row', 1, 30, 8),
  comparisonSet(earlierStartWorkout, 'row', 1, 40, 8),
  comparisonSet(emptyPreviousWorkout, 'press', 1, 99, 99, 'reps', 0),
  comparisonSet(emptyPreviousWorkout, 'press', 2, 99, 0, 'seconds'),
  comparisonSet(emptyPreviousWorkout, 'press', 3, 99, -4),
  comparisonSet(equalBoundaryWorkout, 'press', 2, 99, 99, 'reps', 0),
  comparisonSet(equalBoundaryWorkout, 'press', 4, 99, NaN, 'reps'),
  ...eligibleReps,
  comparisonSet(previousPlanWorkout, 'press', 1, 40, 8),
  eligibleTimed,
  comparisonSet(previousPlanWorkout, 'row', 1, 45.5, 6, 'reps'),
  comparisonSet(previousPlanWorkout, 'hold', 1, 150, 30, 'seconds'),
  comparisonSet(sourceWorkout, 'press', 1, 55, 7, 'reps'),
  comparisonSet(sourceWorkout, 'press', 2, 200, 65, 'seconds'),
  comparisonSet(sourceWorkout, 'row', 1, 30.5, 12),
  comparisonSet(sourceWorkout, 'fresh-custom-press', 1, 150, 20, 'reps', 0),
];
const previousExerciseSets = findPreviousExerciseSets(sourceDraft, comparisonWorkouts, comparisonSets);
const previousPress = previousExerciseSets.get('press');
assert.equal(previousPress.reps.workout.id, equalBoundaryWorkout.id, 'a saved workout ending at the exact start is eligible');
assert.deepEqual(previousPress.reps.sets.map(set => set.id).sort(), eligibleReps.map(set => set.id).sort(), 'legacy reps and explicit reps share a unit, but invalid or unchecked groups are omitted');
assert.equal(previousPress.seconds.workout.id, previousPlanWorkout.id, 'units can reference separate workouts');
assert.deepEqual(previousPress.seconds.sets, [eligibleTimed]);
assert.equal(previousExerciseSets.get('row').reps.workout.id, earlierFinishWorkout.id, 'choose latest start among workouts that finished before the cutoff');
assert.equal(previousExerciseSets.get('fresh-custom-press'), undefined);
assert.equal(previousExerciseSets.get('hold').reps, undefined);
assert.deepEqual(findPreviousExerciseSets(sourceWorkout, comparisonWorkouts, comparisonSets), previousExerciseSets, 'the source cannot become its own reference');
assert.deepEqual(findWorkoutComparison(sourceWorkout, comparisonWorkouts, comparisonSets), {
  previousWorkout: previousPlanWorkout,
  current: { completedSets: 3, volume: 751, timedSeconds: 65 },
  previous: { completedSets: 4, volume: 593, timedSeconds: 75 },
});
const samePlanBoundary = comparisonWorkouts.map(workout => workout.id === equalBoundaryWorkout.id
  ? { ...workout, planId: sourceWorkout.planId } : workout);
assert.equal(findWorkoutComparison(sourceWorkout, samePlanBoundary, comparisonSets)?.previousWorkout.id, equalBoundaryWorkout.id);
assert.equal(findWorkoutComparison(sourceDraft, comparisonWorkouts, comparisonSets), null);
assert.equal(findWorkoutComparison({ ...sourceWorkout, planId: null }, comparisonWorkouts, comparisonSets), null);
assert.equal(findWorkoutComparison({ ...sourceWorkout, planId: 'missing' }, comparisonWorkouts, comparisonSets), null);

// Body and nutrition trends: id tie-break, full-list delta, 8-entry window, finite body fat, local-noon sums.
const { buildBodyTrend, buildNutritionTrend } = loadSource(path.join(root, 'src/lib/wellness-trend.ts'));
const atNoon = day => new Date(2026, 10, day, 12).toISOString();
const bodyEntry = (id, day, weight, bodyFat) => ({ id, recordedAt: atNoon(day), weight, bodyFat });
const bodyEntries = [
  bodyEntry('b', 12, 81.5, null),
  bodyEntry('11', 11, 81, 15),
  bodyEntry('10', 10, 80.5, 15.5),
  bodyEntry('09', 9, 80, 16),
  bodyEntry('08', 8, 79.5, null),
  bodyEntry('07', 7, 79, 16.5),
  bodyEntry('06', 6, 78.5, 17),
  bodyEntry('05', 5, 78, Number.POSITIVE_INFINITY),
  bodyEntry('04', 4, 77.5, 17.5),
  bodyEntry('03', 3, 77, 18),
  bodyEntry('02', 2, 76.5, 18.5),
  bodyEntry('01', 1, 70, 22),
  bodyEntry('a', 12, 81, Number.NaN),
];
const bodyTrend = buildBodyTrend(bodyEntries);
assert.equal(bodyTrend.latest.id, 'b', 'equal recordedAt breaks ties by id ascending');
assert.equal(bodyTrend.previous.id, 'a');
assert.equal(bodyTrend.weightDelta, 0.5);
assert.deepEqual(bodyTrend.points.map(point => point.id), ['06', '07', '08', '09', '10', '11', 'a', 'b']);
assert.equal(bodyTrend.points.length, 8);
assert.ok(!bodyTrend.points.some(point => point.id === '01'));
assert.deepEqual(bodyTrend.fatPoints, [
  { id: '02', recordedAt: atNoon(2), bodyFat: 18.5 },
  { id: '03', recordedAt: atNoon(3), bodyFat: 18 },
  { id: '04', recordedAt: atNoon(4), bodyFat: 17.5 },
  { id: '06', recordedAt: atNoon(6), bodyFat: 17 },
  { id: '07', recordedAt: atNoon(7), bodyFat: 16.5 },
  { id: '09', recordedAt: atNoon(9), bodyFat: 16 },
  { id: '10', recordedAt: atNoon(10), bodyFat: 15.5 },
  { id: '11', recordedAt: atNoon(11), bodyFat: 15 },
], 'null, NaN and infinite bodyFat are excluded from fat points');
assert.equal(buildBodyTrend([bodyEntry('only', 1, 70, null)]).weightDelta, null);
assert.equal(buildBodyTrend([bodyEntry('earlier', 1, 70, 18), bodyEntry('later', 2, 69.75, null)]).weightDelta, -0.25);

const foodEntry = (id, day, calories, protein, carbs, fat) => ({
  id,
  loggedAt: new Date(2026, 10, day, 12).toISOString(),
  meal: '午餐',
  name: id,
  portion: '1 份',
  calories,
  protein,
  carbs,
  fat,
});
const nutritionDays = buildNutritionTrend([
  foodEntry('d1', 1, 500, 20, 40, 10),
  foodEntry('d2', 2, 1, 1, 1, 1),
  foodEntry('d3', 3, 1, 1, 1, 1),
  foodEntry('d4', 4, 1, 1, 1, 1),
  foodEntry('d5', 5, 1, 1, 1, 1),
  foodEntry('noon-a', 6, 1.04, 1.06, 2.24, 0.14),
  foodEntry('noon-b', 6, 1.04, 1.06, 2.24, 0.14),
  foodEntry('d8', 8, 2, 2, 2, 2),
  foodEntry('d9', 9, 3, 3, 3, 3),
]);
assert.deepEqual(nutritionDays.map(day => day.day), [
  '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-08', '2026-11-09',
], 'only the last 7 recorded local days are returned, with no empty day inserted');
assert.equal(nutritionDays.find(day => day.day === '2026-11-06').day, localDayKey(new Date(2026, 10, 6, 12)));
assert.deepEqual(nutritionDays.find(day => day.day === '2026-11-06'), {
  day: '2026-11-06',
  calories: 2.1,
  protein: 2.1,
  carbs: 4.5,
  fat: 0.3,
}, 'two meals on one local noon day are summed, then rounded to one decimal');

// Copying keeps independent targets, including repeated exercises and zero-rest timed work.
const { draftPlanCopy, prioritizePlans } = loadSource(path.join(root, 'src/lib/plan-library.ts'));
const sourcePlan = { id: 'copy-source', name: '我的计划', note: '说明', createdAt: '2026-11-07' };
const libraryPlans = [
  { ...sourcePlan, id: 'newer', name: '较新计划' },
  sourcePlan,
  { ...sourcePlan, id: 'existing-copy', name: '我的计划 · 副本' },
];
assert.deepEqual(prioritizePlans(libraryPlans, ['copy-source', 'newer', 'missing']).map(plan => plan.id), ['newer', 'copy-source', 'existing-copy']);
const sourceTargets = [
  { id: 'timed', planId: sourcePlan.id, exerciseId: 'repeat-exercise', sortOrder: 1, sets: 2, reps: 45, weight: 0, unit: 'seconds', restSeconds: 0 },
  { id: 'legacy', planId: sourcePlan.id, exerciseId: 'repeat-exercise', sortOrder: 0, sets: 3, reps: 8, weight: 42.5 },
  { id: 'other-plan', planId: 'newer', exerciseId: 'ignored', sortOrder: 0, sets: 1, reps: 10, weight: 10 },
];
const copiedDraft = draftPlanCopy(sourcePlan, sourceTargets, libraryPlans);
assert.equal(copiedDraft.name, '我的计划 · 副本（2）');
assert.equal(copiedDraft.note, sourcePlan.note);
assert.deepEqual(copiedDraft.items, [
  { exerciseId: 'repeat-exercise', sets: 3, reps: 8, weight: 42.5, unit: 'reps', restSeconds: 90 },
  { exerciseId: 'repeat-exercise', sets: 2, reps: 45, weight: 0, unit: 'seconds', restSeconds: 0 },
]);
copiedDraft.items[0].weight = 50;
assert.equal(sourceTargets[1].weight, 42.5, 'editing the draft must not mutate its source');
assert.equal(sourceTargets[0].id, 'timed', 'copy preparation must not reorder source items');

// Reusing a row rechecks its saved reference inside the write transaction.
const reuse = database();
await migrate(reuse.db);
const reuseExercises = reuse.native.prepare('SELECT id FROM exercises ORDER BY id LIMIT 2').all();
const reuseExercise = reuseExercises[0].id;
const reuseOtherExercise = reuseExercises[1].id;
const insertReuseWorkout = reuse.native.prepare('INSERT INTO workouts VALUES (?, NULL, ?, ?, ?, ?)');
insertReuseWorkout.run('reuse-old', '旧训练', '2026-11-01T10:00:00Z', '2026-11-01T11:00:00Z', '保留');
insertReuseWorkout.run('reuse-last', '上次训练', '2026-11-02T10:00:00Z', '2026-11-02T11:00:00Z', '保留');
insertReuseWorkout.run('reuse-active', '当前训练', '2026-11-03T10:00:00Z', null, '当前笔记');
insertReuseWorkout.run('reuse-overlap', '重叠训练', '2026-11-03T09:00:00Z', '2026-11-03T10:01:00Z', '保留');
const insertReuseSet = (id, workoutId, setNumber, weight, reps, completed, unit = 'reps', exerciseId = reuseExercise) => {
  reuse.native.prepare('INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, unit, restSeconds) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)')
    .run(id, workoutId, exerciseId, setNumber, weight, reps, completed, unit, workoutId === 'reuse-active' ? 120 : 30);
};
insertReuseSet('reuse-old-1', 'reuse-old', 1, 20, 12, 1);
insertReuseSet('reuse-old-2', 'reuse-old', 2, 25, 10, 1);
insertReuseSet('reuse-last-1', 'reuse-last', 1, 30, 8, 1);
insertReuseSet('reuse-unchecked', 'reuse-last', 2, 99, 99, 0);
insertReuseSet('reuse-last-2', 'reuse-last', 3, 40, 6, 1);
insertReuseSet('reuse-last-time', 'reuse-last', 4, 0, 60, 1, 'seconds');
insertReuseSet('reuse-last-other', 'reuse-last', 1, 10, 15, 1, 'reps', reuseOtherExercise);
insertReuseSet('reuse-overlap-1', 'reuse-overlap', 1, 99, 99, 1);
insertReuseSet('reuse-target-1', 'reuse-active', 1, 12, 12, 1);
insertReuseSet('reuse-target-2', 'reuse-active', 2, 11, 11, 0);
insertReuseSet('reuse-target-3', 'reuse-active', 3, 11, 11, 0);
insertReuseSet('reuse-target-time', 'reuse-active', 4, 0, 30, 0, 'seconds');
const reuseGetSet = reuse.native.prepare('SELECT * FROM workout_sets WHERE id = ?');
const reuseSourceBefore = reuseGetSet.get('reuse-last-2');
const reuseTargetBefore = reuseGetSet.get('reuse-target-2');
await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'missing', 'reuse-last-1'), /找不到/);
await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'reuse-last-2', 'reuse-old-2'), /进行中的训练/);
await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'reuse-target-1', 'reuse-last-1'), /已完成/);
for (const wrongSource of ['reuse-last-1', 'reuse-last-time', 'reuse-last-other', 'reuse-old-2', 'reuse-overlap-1']) {
  await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'reuse-target-2', wrongSource), /已变更/);
}
await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'reuse-target-3', 'reuse-last-2'), /已变更/);
assert.deepEqual(reuseGetSet.get('reuse-target-2'), reuseTargetBefore);
assert.deepEqual(await reusePreviousWorkoutSet(reuse.db, 'reuse-target-2', 'reuse-last-2'), { weight: 40, reps: 6 }, 'completed current positions still reserve their prior ordinal');
assert.deepEqual({ ...reuseGetSet.get('reuse-target-2') }, { ...reuseTargetBefore, weight: 40, reps: 6 }, 'reuse writes weight and target only');
assert.deepEqual(await reusePreviousWorkoutSet(reuse.db, 'reuse-target-2', 'reuse-last-2'), { weight: 40, reps: 6 }, 'retrying an unchanged row is safe');
assert.deepEqual(await reusePreviousWorkoutSet(reuse.db, 'reuse-target-time', 'reuse-last-time'), { weight: 0, reps: 60 });
assert.equal(reuseGetSet.get('reuse-target-time').unit, 'seconds');
assert.equal(reuseGetSet.get('reuse-target-time').restSeconds, 120);
for (const [weight, reps] of [[2001, 6], [-1, 6], [Infinity, 6], [40, 1001], [40, 1.5], [40, 0]]) {
  reuse.native.prepare('UPDATE workout_sets SET weight = ?, reps = ? WHERE id = ?').run(weight, reps, 'reuse-last-2');
  await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'reuse-target-2', 'reuse-last-2'), /已变更|范围/);
}
reuse.native.prepare('UPDATE workout_sets SET weight = 40, reps = 6 WHERE id = ?').run('reuse-last-2');
reuse.native.prepare('UPDATE workout_sets SET completed = 0 WHERE id = ?').run('reuse-last-2');
await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'reuse-target-2', 'reuse-last-2'), /已变更/);
reuse.native.prepare('UPDATE workout_sets SET completed = 1 WHERE id = ?').run('reuse-last-2');
reuse.native.prepare('UPDATE workout_sets SET weight = 11, reps = 11 WHERE id = ?').run('reuse-target-2');
reuse.native.exec(`CREATE TRIGGER fail_reuse AFTER UPDATE ON workout_sets WHEN NEW.id = 'reuse-target-2'
  BEGIN UPDATE workouts SET note = '意外变更' WHERE id = 'reuse-active'; SELECT RAISE(ABORT, 'forced failure'); END;`);
await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'reuse-target-2', 'reuse-last-2'), /forced failure/);
assert.deepEqual(reuseGetSet.get('reuse-target-2'), reuseTargetBefore, 'a failed reuse rolls back its target');
assert.equal(reuse.native.prepare('SELECT note FROM workouts WHERE id = ?').get('reuse-active').note, '当前笔记');
assert.deepEqual(reuseGetSet.get('reuse-last-2'), reuseSourceBefore, 'reusing never edits the source history');
reuse.native.exec('DROP TRIGGER fail_reuse');
reuse.native.prepare('UPDATE workout_sets SET completed = 1 WHERE id = ?').run('reuse-target-2');
await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'reuse-target-2', 'reuse-last-2'), /已完成/);
reuse.native.prepare('UPDATE workout_sets SET completed = 0 WHERE id = ?').run('reuse-target-2');
reuse.native.prepare('UPDATE workouts SET endedAt = ? WHERE id = ?').run('2026-11-03T11:00:00Z', 'reuse-active');
await assert.rejects(reusePreviousWorkoutSet(reuse.db, 'reuse-target-2', 'reuse-last-2'), /进行中的训练/);
reuse.native.close();

// Replacement starts new rows with the new exercise's defaults and keeps prior data isolated.
const replacement = database();
await migrate(replacement.db);
const replacementSource = replacement.native.prepare('SELECT id FROM exercises WHERE name = ? AND isCustom = 0').get('杠铃卧推').id;
const replacementTimed = replacement.native.prepare('SELECT id FROM exercises WHERE name = ? AND isCustom = 0').get('平板支撑').id;
const replacementExisting = replacement.native.prepare('SELECT id FROM exercises WHERE name = ? AND isCustom = 0').get('卷腹').id;
replacement.native.prepare('INSERT INTO exercises VALUES (?, ?, ?, ?, 1)').run('replacement-custom', '平板支撑', '核心', '自定义');
const replacementPlan = replacement.native.prepare('SELECT id FROM plans LIMIT 1').get().id;
const insertReplacementWorkout = replacement.native.prepare('INSERT INTO workouts VALUES (?, ?, ?, ?, ?, ?)');
insertReplacementWorkout.run('replacement-active', replacementPlan, '保留训练', '2026-11-07T10:00:00Z', null, '保留笔记');
insertReplacementWorkout.run('replacement-history', replacementPlan, '保留历史', '2026-11-06T10:00:00Z', '2026-11-06T11:00:00Z', '历史笔记');
const insertReplacementSet = replacement.native.prepare('INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, unit, restSeconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
insertReplacementSet.run('replacement-source-2', 'replacement-active', replacementSource, 3, 2, 40, 8, 0, 'reps', 0);
insertReplacementSet.run('replacement-source-5', 'replacement-active', replacementSource, 3, 5, 45, 6, 0, 'reps', 150);
insertReplacementSet.run('replacement-other', 'replacement-active', replacementExisting, 4, 1, 0, 20, 1, 'reps', 90);
insertReplacementSet.run('replacement-past', 'replacement-history', replacementSource, 0, 1, 30, 10, 1, 'reps', 90);
const replacementRows = (workoutId = 'replacement-active') => replacement.native.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder, setNumber, id').all(workoutId);
const replacementBefore = replacementRows();
const replacementHistory = replacementRows('replacement-history');
const replacementWorkouts = replacement.native.prepare('SELECT * FROM workouts ORDER BY id').all();
const replacementPlans = replacement.native.prepare('SELECT * FROM plans ORDER BY id').all();
const replacementItems = replacement.native.prepare('SELECT * FROM plan_items ORDER BY id').all();
await assert.rejects(replaceWorkoutExercise(replacement.db, 'missing', replacementSource, replacementTimed), /进行中/);
await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-history', replacementSource, replacementTimed), /进行中/);
await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', 'missing', replacementTimed), /找不到要替换/);
await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', replacementSource, replacementSource), /不同的动作/);
await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', replacementSource, 'missing'), /找不到替换/);
await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', replacementSource, replacementExisting), /已在本次训练/);
for (const expectedIds of [[], ['replacement-source-2'], ['replacement-source-2', 'replacement-source-2'], ['missing', 'replacement-source-5']]) {
  await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', replacementSource, replacementTimed, expectedIds), /组数已变更/);
}
await assert.rejects(addWorkoutExercise(replacement.db, 'missing', replacementTimed), /进行中的训练/);
await assert.rejects(addWorkoutExercise(replacement.db, 'replacement-history', replacementTimed), /进行中的训练/);
await assert.rejects(addWorkoutExercise(replacement.db, 'replacement-active', 'missing'), /找不到这个动作/);
await assert.rejects(addWorkoutExercise(replacement.db, 'replacement-active', replacementSource), /已在本次训练/);
replacement.native.prepare('UPDATE workout_sets SET completed = 1 WHERE id = ?').run('replacement-source-5');
await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', replacementSource, replacementTimed), /已有完成组/);
replacement.native.prepare('UPDATE workout_sets SET completed = 0 WHERE id = ?').run('replacement-source-5');
for (const trigger of [
  `BEFORE INSERT ON workout_sets WHEN NEW.workoutId = 'replacement-active' AND NEW.setNumber = 5`,
  `AFTER DELETE ON workout_sets WHEN OLD.id = 'replacement-source-2'`,
]) {
  replacement.native.exec(`CREATE TRIGGER fail_replacement ${trigger} BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);
  await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', replacementSource, replacementTimed), /forced failure/);
  assert.deepEqual(replacementRows(), replacementBefore, 'insert/delete failures restore the entire original group');
  replacement.native.exec('DROP TRIGGER fail_replacement');
}
await replaceWorkoutExercise(replacement.db, 'replacement-active', replacementSource, replacementTimed, ['replacement-source-5', 'replacement-source-2']);
const replacementTimedRows = replacementRows().filter(set => set.exerciseId === replacementTimed);
const oldSourceRows = replacementBefore.filter(set => set.exerciseId === replacementSource);
assert.deepEqual(replacementTimedRows.map(({ id, ...set }) => set), oldSourceRows.map(({ id, ...set }) => ({ ...set, exerciseId: replacementTimed, weight: 0, reps: 30, unit: 'seconds' })), 'timed defaults reset targets while retaining group count, position, numbering and each rest interval');
assert.ok(replacementTimedRows.every(set => !oldSourceRows.some(old => old.id === set.id)));
assert.equal(replacement.native.prepare('UPDATE workout_sets SET weight = 999, reps = 999 WHERE id IN (?, ?)').run('replacement-source-2', 'replacement-source-5').changes, 0, 'late old-row writes cannot reach the replacement');
await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', replacementSource, replacementTimed), /找不到要替换/);
await replaceWorkoutExercise(replacement.db, 'replacement-active', replacementTimed, 'replacement-custom');
const replacementCustomRows = replacementRows().filter(set => set.exerciseId === 'replacement-custom');
assert.deepEqual(replacementCustomRows.map(({ id, ...set }) => set), oldSourceRows.map(({ id, ...set }) => ({ ...set, exerciseId: 'replacement-custom', weight: 0, reps: 10, unit: 'reps' })), 'same-name custom exercises use repetition defaults');
assert.ok(replacementCustomRows.every(set => !replacementTimedRows.some(old => old.id === set.id)));
assert.deepEqual(replacementRows().filter(set => set.id === 'replacement-other'), replacementBefore.filter(set => set.id === 'replacement-other'));
assert.deepEqual(replacementRows('replacement-history'), replacementHistory);
assert.deepEqual(replacement.native.prepare('SELECT * FROM workouts ORDER BY id').all(), replacementWorkouts);
assert.deepEqual(replacement.native.prepare('SELECT * FROM plans ORDER BY id').all(), replacementPlans);
assert.deepEqual(replacement.native.prepare('SELECT * FROM plan_items ORDER BY id').all(), replacementItems);
await assert.rejects(appendWorkoutSet(replacement.db, 'replacement-history', replacementSource), /进行中的训练/);
await appendWorkoutSet(replacement.db, 'replacement-active', 'replacement-custom');
await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', 'replacement-custom', replacementTimed, replacementCustomRows.map(set => set.id)), /组数已变更/);
await replaceWorkoutExercise(replacement.db, 'replacement-active', 'replacement-custom', replacementTimed);
assert.equal(replacementRows().filter(set => set.exerciseId === replacementTimed).length, 3, 'an append that commits first is included in the replacement');
const pendingAppendDb = {
  ...replacement.db,
  withExclusiveTransactionAsync: async task => {
    // A replacement wins while the already-requested append is waiting for its transaction.
    await replaceWorkoutExercise(replacement.db, 'replacement-active', replacementTimed, 'replacement-custom');
    await replacement.db.withExclusiveTransactionAsync(task);
  },
};
await assert.rejects(appendWorkoutSet(pendingAppendDb, 'replacement-active', replacementTimed), /已变更/);
assert.equal(replacementRows().filter(set => set.exerciseId === replacementTimed).length, 0, 'a delayed append cannot recreate the old exercise');
assert.equal(replacementRows().filter(set => set.exerciseId === 'replacement-custom').length, 3);
const pendingAddDb = {
  ...replacement.db,
  withExclusiveTransactionAsync: async task => {
    await replaceWorkoutExercise(replacement.db, 'replacement-active', 'replacement-custom', replacementTimed);
    await replacement.db.withExclusiveTransactionAsync(task);
  },
};
await assert.rejects(addWorkoutExercise(pendingAddDb, 'replacement-active', replacementTimed), /已在本次训练/);
assert.equal(replacementRows().filter(set => set.exerciseId === replacementTimed).length, 3, 'a pending add cannot duplicate a replacement that commits first');
await addWorkoutExercise(replacement.db, 'replacement-active', 'replacement-custom');
await assert.rejects(replaceWorkoutExercise(replacement.db, 'replacement-active', replacementTimed, 'replacement-custom'), /已在本次训练/);
const addedCustom = replacementRows().filter(set => set.exerciseId === 'replacement-custom');
assert.equal(addedCustom.length, 1, 'an add that commits first remains a single independent group');
assert.deepEqual([addedCustom[0].sortOrder, addedCustom[0].setNumber, addedCustom[0].weight, addedCustom[0].reps, addedCustom[0].unit, addedCustom[0].restSeconds], [5, 1, 0, 10, 'reps', 90]);
replacement.native.close();

// Moving groups persists one normalized order while retaining every set's other fields.
const moveDirectory = fs.mkdtempSync(path.join(tmpdir(), 'lianji-reorder-'));
const moveFile = path.join(moveDirectory, 'training.db');
const move = database(moveFile);
await migrate(move.db);
const [moveA, moveB, moveC, moveD] = move.native.prepare('SELECT id FROM exercises ORDER BY id LIMIT 4').all().map(exercise => exercise.id);
const movePlan = move.native.prepare('SELECT id FROM plans LIMIT 1').get().id;
const insertMoveWorkout = move.native.prepare('INSERT INTO workouts VALUES (?, ?, ?, ?, ?, ?)');
insertMoveWorkout.run('move-active', movePlan, '保留训练', '2026-11-07T10:00:00Z', null, '保留笔记');
insertMoveWorkout.run('move-history', movePlan, '保留历史', '2026-11-06T10:00:00Z', '2026-11-06T11:00:00Z', '历史笔记');
const insertMoveSet = move.native.prepare('INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, unit, restSeconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
insertMoveSet.run('move-a-1', 'move-active', moveA, 5, 7, 45, 8, 1, 'reps', 0);
insertMoveSet.run('move-a-2', 'move-active', moveA, 9, 3, 0, 45, 0, 'seconds', 120);
insertMoveSet.run('move-b-1', 'move-active', moveB, 12, 2, 0, 30, 1, 'seconds', 60);
insertMoveSet.run('move-c-1', 'move-active', moveC, 30, 1, 10, 12, 0, 'reps', 90);
insertMoveSet.run('move-c-2', 'move-active', moveC, 30, 4, 12, 10, 1, 'reps', 150);
insertMoveSet.run('move-past', 'move-history', moveA, 17, 1, 30, 10, 1, 'reps', 90);
const moveRows = () => move.native.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder, setNumber, id').all('move-active');
const moveOrder = () => [...new Set(moveRows().map(set => set.exerciseId))];
const moveBefore = moveRows();
const movePreserved = move.native.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY id').all('move-history');
const moveWorkouts = move.native.prepare('SELECT * FROM workouts ORDER BY id').all();
const movePlans = move.native.prepare('SELECT * FROM plans ORDER BY id').all();
const moveItems = move.native.prepare('SELECT * FROM plan_items ORDER BY id').all();
const originalMoveOrder = [moveA, moveB, moveC];
await assert.rejects(moveWorkoutExercise(move.db, 'move-active', moveB, 0, originalMoveOrder), /向上或向下/);
await assert.rejects(moveWorkoutExercise(move.db, 'missing', moveB, -1, originalMoveOrder), /进行中/);
await assert.rejects(moveWorkoutExercise(move.db, 'move-history', moveB, -1, [moveA]), /进行中/);
await assert.rejects(moveWorkoutExercise(move.db, 'move-active', 'missing', -1, originalMoveOrder), /找不到要移动/);
await assert.rejects(moveWorkoutExercise(move.db, 'move-active', moveA, -1, originalMoveOrder), /最前面/);
await assert.rejects(moveWorkoutExercise(move.db, 'move-active', moveC, 1, originalMoveOrder), /最后面/);
for (const expectedIds of [[moveA, moveC, moveB], [moveA, moveA, moveC], [moveA, moveB], [...originalMoveOrder, moveD]]) {
  await assert.rejects(moveWorkoutExercise(move.db, 'move-active', moveB, -1, expectedIds), /列表已变更/);
}
assert.deepEqual(moveRows(), moveBefore, 'failed guards preserve the sparse source order');
move.native.exec(`CREATE TRIGGER fail_move BEFORE UPDATE OF sortOrder ON workout_sets WHEN OLD.id = 'move-a-1'
  BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);
await assert.rejects(moveWorkoutExercise(move.db, 'move-active', moveB, -1, originalMoveOrder), /forced failure/);
assert.deepEqual(moveRows(), moveBefore, 'a later group update failure rolls back every earlier order write');
move.native.exec('DROP TRIGGER fail_move');
await moveWorkoutExercise(move.db, 'move-active', moveB, -1, originalMoveOrder);
const firstMoveOrder = [moveB, moveA, moveC];
assert.deepEqual(moveOrder(), firstMoveOrder);
assert.deepEqual(moveRows().map(set => set.sortOrder), [0, 1, 2, 3, 4]);
assert.deepEqual(moveRows().filter(set => set.exerciseId === moveA).map(set => set.id), ['move-a-1', 'move-a-2'], 'different legacy sort orders retain internal display order even when set numbers run backward');
const unchangedSetFields = rows => rows.map(({ sortOrder, ...set }) => set).sort((a, b) => a.id.localeCompare(b.id));
assert.deepEqual(unchangedSetFields(moveRows()), unchangedSetFields(moveBefore), 'mixed units, completed sets, IDs, targets, numbering and rest remain intact');
const moveAfterAddDb = {
  ...move.db,
  withExclusiveTransactionAsync: async task => {
    await addWorkoutExercise(move.db, 'move-active', moveD);
    await move.db.withExclusiveTransactionAsync(task);
  },
};
await assert.rejects(moveWorkoutExercise(moveAfterAddDb, 'move-active', moveA, 1, firstMoveOrder), /列表已变更/);
assert.deepEqual(moveOrder(), [...firstMoveOrder, moveD], 'a pending move rejects an intervening added group');
await appendWorkoutSet(move.db, 'move-active', moveA);
await moveWorkoutExercise(move.db, 'move-active', moveA, 1, [...firstMoveOrder, moveD]);
assert.deepEqual(moveOrder(), [moveB, moveC, moveA, moveD]);
assert.equal(moveRows().filter(set => set.exerciseId === moveA).length, 3);
assert.deepEqual(moveRows().filter(set => set.exerciseId === moveA).map(set => set.sortOrder), [3, 4, 5], 'an appended row follows its group into the new order');
assert.deepEqual(move.native.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY id').all('move-history'), movePreserved);
assert.deepEqual(move.native.prepare('SELECT * FROM workouts ORDER BY id').all(), moveWorkouts);
assert.deepEqual(move.native.prepare('SELECT * FROM plans ORDER BY id').all(), movePlans);
assert.deepEqual(move.native.prepare('SELECT * FROM plan_items ORDER BY id').all(), moveItems);
const persistedMove = moveRows();
move.native.close();
const reopenedMove = new DatabaseSync(moveFile);
assert.deepEqual(reopenedMove.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder, setNumber, id').all('move-active'), persistedMove, 'reordered groups survive closing and reopening SQLite');
reopenedMove.close();
fs.rmSync(moveDirectory, { recursive: true, force: true });

// A v3 JSON backup restores new set fields without changing the format version.
const { mergeBackup, latestSnapshot, undoLastImport } = loadSource(path.join(root, 'src/lib/backup.ts'));
const v3 = database();
await migrate(v3.db);
const imported = {
  ...await exportBackup(v3.db),
  preferences: { weightUnit: 'lb', calorieGoal: 2100, proteinGoal: 130 },
};
const v3Date = '2026-11-21T08:00:00.000Z';
imported.tables.workouts.push(
  { id: 'imported-finished', planId: null, name: '已保存', startedAt: v3Date, endedAt: v3Date, note: '' },
  { id: 'imported-active', planId: null, name: '还在练', startedAt: v3Date, endedAt: null, note: '' },
);
imported.tables.workout_sets.push(
  { id: 'imported-warmup', workoutId: 'imported-finished', exerciseId: 'barbell_bench', sortOrder: 0, setNumber: 1, reps: 8, weight: 80, completed: 1, unit: 'reps', kind: 'warmup', rpe: 6.5 },
  { id: 'imported-working', workoutId: 'imported-finished', exerciseId: 'barbell_bench', sortOrder: 0, setNumber: 2, reps: 5, weight: 60, completed: 1, unit: 'reps', kind: 'working', rpe: 8 },
);
const decoded = parseBackup(JSON.stringify(imported));
assert.equal((await mergeBackup(v3.db, decoded)).workouts, 1);
const v3Export = await exportBackup(v3.db);
assert.equal(v3Export.tables.workouts.length, 1, 'unfinished sessions are omitted from merge');
assert.equal(v3Export.preferences.weightUnit, 'lb');
assert.equal(v3Export.tables.workout_sets.find(set => set.id === 'imported-warmup').rpe, 6.5);
assert.equal(volumeOf(v3Export.tables.workout_sets), 300, 'warm-up load never counts toward volume');
const v3Progress = buildTrainingProgress(v3Export.tables.workouts, v3Export.tables.workout_sets);
assert.equal(v3Progress.byExercise.get('barbell_bench').best.e1rm.e1rm, 70);
for (let attempt = 0; attempt < 3; attempt++) {
  assert.equal((await mergeBackup(v3.db, decoded)).workouts, 0, 'repeated merge is idempotent');
}
assert.equal(v3.native.prepare('SELECT COUNT(*) AS count FROM backup_snapshots').get().count, 3);
assert.equal((await latestSnapshot(v3.db)).reason, 'merge');
await undoLastImport(v3.db);
assert.equal((await exportBackup(v3.db)).tables.workouts.length, 1, 'undo restores the immediate pre-import state');
assert.equal(v3.native.prepare('SELECT COUNT(*) AS count FROM backup_snapshots').get().count, 2);
const invalidRpe = structuredClone(decoded);
invalidRpe.tables.workout_sets[0].rpe = 8.2;
assert.throws(() => parseBackup(JSON.stringify(invalidRpe)), /rpe/i);
v3.native.close();

// Single-day trials use the existing template catalog without enrolling in a program.
{
  const { matchingPrograms, matchingSessionDays } = loadSource(path.join(root, 'src/lib/program-calendar.ts'));
  const { startSingleSession } = loadSource(path.join(root, 'src/lib/workout-storage.ts'));
  const home = matchingPrograms('入门力量', '徒手', '全部项目');
  assert.deepEqual(matchingSessionDays(home, 8), []);
  const days = matchingSessionDays(home, 12);
  assert.deepEqual(days.map(({ day, sets }) => [day.id, sets]), [['b', 10], ['a', 12]]);
  assert.deepEqual(matchingSessionDays(home, 10).map(({ day }) => day.id), ['b']);
  const { db, native } = database();
  await migrate(db);
  const plansBefore = await db.getAllAsync('SELECT * FROM plans ORDER BY id');
  await assert.rejects(startSingleSession(db, home[0].id, 'missing-day'), /没有找到/);
  native.exec("CREATE TRIGGER reject_partial_trial BEFORE INSERT ON workout_sets WHEN NEW.sortOrder = 1 BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  await assert.rejects(startSingleSession(db, home[0].id, 'b'), /test rollback/);
  assert.equal(native.prepare('SELECT COUNT(*) AS n FROM workouts').get().n, 0);
  assert.equal(native.prepare('SELECT COUNT(*) AS n FROM workout_sets').get().n, 0);
  native.exec('DROP TRIGGER reject_partial_trial');
  await startSingleSession(db, home[0].id, 'b');
  const workout = native.prepare('SELECT * FROM workouts').get();
  assert.equal(workout.planId, null);
  assert.equal(workout.name, '居家徒手 · 徒手 B');
  const actual = native.prepare('SELECT e.name, s.* FROM workout_sets s JOIN exercises e ON e.id = s.exerciseId ORDER BY s.sortOrder, s.setNumber').all();
  assert.equal(actual.length, 10);
  assert.ok(actual.every(s => s.workoutId === workout.id && s.completed === 0 && s.weight === 0 && s.restSeconds === 90 && s.kind === 'working'));
  assert.deepEqual(actual.filter(s => s.setNumber === 1).map(s => [s.name, s.reps, s.unit]), [
    ['徒手弓步蹲', 10, 'reps'], ['俯卧撑', 8, 'reps'], ['臀桥', 15, 'reps'], ['平板支撑', 20, 'seconds'], ['卷腹', 15, 'reps'],
  ]);
  assert.deepEqual(actual.map(s => s.setNumber), [1, 2, 1, 2, 1, 2, 1, 2, 1, 2]);
  await assert.rejects(startSingleSession(db, home[0].id, 'a'), /已有进行中的训练/);
  assert.equal(native.prepare('SELECT COUNT(*) AS n FROM workouts').get().n, 1);
  assert.equal(native.prepare('SELECT COUNT(*) AS n FROM workout_sets').get().n, 10);
  assert.deepEqual(await db.getAllAsync('SELECT * FROM plans ORDER BY id'), plansBefore);
  assert.deepEqual(await readTrainingSchedule(db), []);
  native.close();
  console.log('Passed: single-day set limits, ordering, timed/repetition targets, atomic rollback, active-session protection and unchanged plans/calendar.');
}

// v3.1: exact gear matches, calendar rotation and atomic plan/schedule writes.
{
  const { matchingPrograms, buildProgramCalendar, programAdherence } = loadSource(path.join(root, 'src/lib/program-calendar.ts'));
  const { scheduleProgram } = loadSource(path.join(root, 'src/lib/import-plan-template.ts'));
  const run = trainingPrograms.find(program => program.id === 'half-marathon-strength');
  assert.deepEqual(matchingPrograms('专项力量', '徒手', '半马'), []);
  assert.deepEqual(matchingPrograms('专项力量', '健身房', '半马').map(p => p.id), [run.id]);
  assert.deepEqual(matchingPrograms('入门力量', '徒手', '全部项目').map(p => p.id), ['home-bodyweight']);
  assert.deepEqual(matchingPrograms('入门力量', '哑铃和自重', '全部项目').map(p => p.id), ['home-dumbbell', 'home-bodyweight']);
  // Local Wednesday start; three selected weekdays keep rotating A/B across the week boundary.
  const startDay = '2030-12-25';
  const pattern = { startDay, weeks: 2, weekdays: [1, 3, 6] };
  const slots = buildProgramCalendar(run, pattern, startDay);
  assert.deepEqual(slots.map(s => s.day), ['2030-12-25','2030-12-28','2030-12-30','2031-01-01','2031-01-04','2031-01-06']);
  assert.deepEqual(slots.map(s => s.planId), slots.map((_, i) => templatePlanId(run.id, run.days[i % 2].id)));
  for (const bad of [{ weeks: 0 }, { weeks: 9 }, { weekdays: [] }, { weekdays: [7] }, { startDay: '2030-12-24' }, { startDay: '2031-02-29' }]) {
    assert.throws(() => buildProgramCalendar(run, { ...pattern, ...bad }, startDay));
  }

  const calendar = database();
  await migrate(calendar.db);
  // Use a moving future start in storage tests to remain reproducible after 2030.
  const future = new Date();
  future.setDate(future.getDate() + 7);
  const futurePattern = { ...pattern, startDay: localDayKey(future) };
  const expected = buildProgramCalendar(run, futurePattern, futurePattern.startDay);
  calendar.native.exec(`CREATE TRIGGER reject_second_slot BEFORE INSERT ON training_schedule WHEN NEW.day = '${expected[1].day}'
    BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
  await assert.rejects(scheduleProgram(calendar.db, run.id, futurePattern), /simulated failure/);
  assert.equal((await readTrainingSchedule(calendar.db)).length, 0);
  assert.equal(calendar.native.prepare('SELECT count(*) AS n FROM plans WHERE id = ?').get(expected[0].planId).n, 0);
  calendar.native.exec('DROP TRIGGER reject_second_slot');
  await importPlanTemplate(calendar.db, run.id);
  await calendar.db.runAsync('UPDATE plans SET name = ? WHERE id = ?', '自定训练日', expected[0].planId);
  await insertScheduledTraining(calendar.db, expected[0].day, 'starter_push');
  await insertScheduledTraining(calendar.db, expected[0].day, expected[0].planId);
  assert.equal(await scheduleProgram(calendar.db, run.id, futurePattern), 5);
  assert.equal(await scheduleProgram(calendar.db, run.id, futurePattern), 0);
  assert.equal((await readTrainingSchedule(calendar.db)).length, 7);
  assert.equal((await calendar.db.getFirstAsync('SELECT name FROM plans WHERE id = ?', expected[0].planId)).name, '自定训练日');
  const [progress] = programAdherence(await readTrainingSchedule(calendar.db), new Set([expected[0].day + '/' + expected[0].planId]), expected[2].day);
  assert.equal(progress.total, 6);
  assert.equal(progress.done, 1);
  assert.equal(progress.missed, 1);
  assert.deepEqual({ ...progress.next }, expected[2]);
  const restoredCalendar = database();
  await migrate(restoredCalendar.db);
  await importBackup(restoredCalendar.db, parseBackup(JSON.stringify(await exportBackup(calendar.db))));
  assert.deepEqual(await readTrainingSchedule(restoredCalendar.db), await readTrainingSchedule(calendar.db));
  restoredCalendar.native.close();
  calendar.native.close();
  console.log('Passed: program matching, date validation, weekly rotation, atomic rollback, repeat enrollment, edited plans, calendar adherence and backup round-trip.');
}

{
  const { latestPlanSessions, planLoadReviews, applyPlanLoad } = loadSource(path.join(root, 'src/lib/plan-load-review.ts'));
  const { finishActiveWorkout } = loadSource(path.join(root, 'src/lib/workout-storage.ts'));
  const { writePreferences } = loadSource(path.join(root, 'src/lib/database.ts'));
  const { formatWeight } = loadSource(path.join(root, 'src/lib/units.ts'));
  const { db, native } = database();
  await migrate(db);
  const exerciseId = 'barbell_bench';
  const planId = 'starter_push';
  const items = await db.getAllAsync('SELECT * FROM plan_items WHERE planId = ?', planId);
  const bench = items.find(item => item.exerciseId === exerciseId);
  const exercises = await db.getAllAsync('SELECT * FROM exercises');
  const set = { exerciseId, weight: 40, reps: 10, completed: 1 };
  const full = [set, { ...set, weight: 45 }, set];
  function review(latest, previous = [], unit = 'kg', targets = [bench]) {
    return planLoadReviews(targets, latest, previous, exercises, unit);
  }
  assert.equal(review(full)[0].weight, 42.5);
  assert.equal(formatWeight(review(full, [], 'lb')[0].weight, 'lb'), '93 lb');
  assert.equal(review([set])[0].action, 'hold', 'deleted sets cannot count as reaching the full plan target');
  assert.equal(review([{ ...set, reps: 8 }], [{ ...set, weight: 0 }])[0].action, 'hold');
  assert.equal(review([{ ...set, reps: 8 }], [set])[0].weight, 35);
  assert.equal(review([{ ...set, reps: 8, weight: 1.5 }], [set])[0].weight, 1.5);
  assert.deepEqual(review([{ ...set, kind: 'warmup' }, { ...set, unit: 'seconds' }, { ...set, weight: 0 }, { ...set, completed: 0 }]), []);
  assert.deepEqual(review(full, [], 'kg', [{ ...bench, unit: 'seconds' }]), []);
  assert.deepEqual(review(full, [], 'kg', [bench, { ...bench, id: 'duplicate' }]), []);
  const [row] = review([...full, { ...set, weight: 150, kind: 'warmup' }]);
  const source = await startWorkoutFromPlan(db, planId);
  await db.runAsync('UPDATE workout_sets SET weight = 40, completed = 1 WHERE workoutId = ? AND exerciseId = ?', source, exerciseId);
  await finishActiveWorkout(db, source, '合成记录');
  const untouchedSets = await db.getAllAsync('SELECT * FROM workout_sets WHERE workoutId = ?', source);
  const active = await startWorkoutFromPlan(db, planId);
  await db.runAsync('UPDATE workout_sets SET reps = 8 WHERE workoutId = ? AND exerciseId = ?', source, exerciseId);
  await assert.rejects(applyPlanLoad(db, source, row), /已变化/, 'history corrections invalidate the preview');
  await db.runAsync('UPDATE workout_sets SET reps = 10 WHERE workoutId = ? AND exerciseId = ?', source, exerciseId);
  await db.runAsync('UPDATE plan_items SET weight = 60 WHERE id = ?', bench.id);
  await assert.rejects(applyPlanLoad(db, source, row), /已变化/);
  assert.equal((await db.getFirstAsync('SELECT weight FROM plan_items WHERE id = ?', bench.id)).weight, 60);
  await db.runAsync('UPDATE plan_items SET weight = 0 WHERE id = ?', bench.id);
  await writePreferences(db, { weightUnit: 'lb' });
  await assert.rejects(applyPlanLoad(db, source, row), /已变化/);
  await writePreferences(db, { weightUnit: 'kg' });
  await applyPlanLoad(db, source, row);
  await applyPlanLoad(db, source, row);
  assert.deepEqual(await db.getAllAsync('SELECT * FROM workout_sets WHERE workoutId = ?', source), untouchedSets);
  assert.ok((await db.getAllAsync('SELECT weight FROM workout_sets WHERE workoutId = ?', active)).every(s => s.weight === 0));
  const updatedItems = await db.getAllAsync('SELECT * FROM plan_items WHERE planId = ?', planId);
  assert.deepEqual(updatedItems.map(item => ({ ...item })),
    items.map(item => ({ ...item, weight: item.id === bench.id ? 42.5 : item.weight })));
  await db.runAsync('DELETE FROM workouts WHERE id = ?', active);
  const next = await startWorkoutFromPlan(db, planId);
  const copied = await db.getAllAsync('SELECT weight FROM workout_sets WHERE workoutId = ? AND exerciseId = ?', next, exerciseId);
  assert.deepEqual(copied.map(s => s.weight), [42.5, 42.5, 42.5]);
  await db.runAsync('UPDATE workout_sets SET completed = 1 WHERE workoutId = ? AND exerciseId = ?', next, exerciseId);
  await finishActiveWorkout(db, next, '');
  await db.runAsync('UPDATE workouts SET endedAt = ? WHERE id = ?', new Date(Date.now() + 60000).toISOString(), next);
  const sessions = latestPlanSessions(await db.getAllAsync('SELECT * FROM workouts'), planId);
  assert.deepEqual(sessions.map(w => w.id), [next, source]);
  await assert.rejects(applyPlanLoad(db, source, row), /已变化/);
  await db.runAsync('DELETE FROM plans WHERE id = ?', planId);
  await assert.rejects(applyPlanLoad(db, next, row), /已变化/);
  native.close();
  console.log('Passed: plan-load review, corrected and obsolete suggestions, kg/lb, selective and idempotent updates, active/history preservation and next-workout defaults.');
}

console.log(`Passed: 34 programs / 69 days / ${media.length} demos with offline teaching / ${media.filter(demo => demo.asset).length} bundled GIF mappings; nine sports; timed intervals and rest retained; legacy schema and data preserved; atomic import, workout repeat and history edits; independent plan copies and favorite ordering; backup, training schedule, favorites and weekly goal round-trip, validation and rollback; calendar, weekly activity, personal-record and training comparison metrics; body and nutrition trends; v3 merge, snapshots, warm-up exclusion, RPE and estimated 1RM.`);

// v3.7: exact rep records, calendar-week nutrition, and portable set rows.
{
  const tiedSets = [
    { ...loggedSet(current, 'bench', 45, 8), setNumber: 3 },
    loggedSet(earlier, 'bench', 45, 8), loggedSet(earlier, 'bench', 50, 5),
    loggedSet(current, 'bench', 40, 5), loggedSet(current, 'bench', 0, 6),
    { ...loggedSet(current, 'bench', 500, 8), kind: 'warmup' },
    loggedSet(draft, 'bench', 1000, 8), loggedSet(current, 'bench', 300, 8, 'seconds'),
    loggedSet(current, 'bench', 200, 8, 'reps', 0),
  ];
  const records = sets => buildTrainingProgress([earlier, draft, current], sets).byExercise.get('bench').repRecords;
  assert.deepEqual(records(tiedSets).map(r => [r.reps, r.weight, r.workout.id, r.matches]),
    [[5, 50, earlier.id, 1], [8, 45, current.id, 2]]);
  assert.equal(records(tiedSets.slice(1))[1].workout.id, earlier.id);
  console.log('Passed: exact rep records, mixed units, ties, source and recalculation after history edits.');
}
{
  const { nutritionWeek } = loadSource(path.join(root, 'src/lib/nutrition-week.ts'));
  const today = new Date(2026, 10, 26, 12);
  const entries = [foodEntry('a', 23, 100, 10, 10, 0), foodEntry('b', 23, 50.5, 5, 5, 0),
    foodEntry('zero', 25, 0, 0, 0, 0), foodEntry('past', 22, 500, 10, 0, 0), foodEntry('future', 27, 20, 2, 0, 0)];
  const week = nutritionWeek(entries, today, today, { calorieGoal: 100, proteinGoal: 15 });
  assert.deepEqual([week.logged, week.elapsed, week.hasEarlier], [2, 4, true]);
  assert.equal(week.rows[0].entries.length, 2);
  assert.equal(week.rows[1].entries.length, 0);
  assert.equal(week.rows[4].future, true);
  assert.equal(week.rows[4].entries.length, 0);
  assert.deepEqual(week.calories, { mean: 75.3, comparison: { above: 1, below: 1, equal: 0 } });
  assert.deepEqual(week.protein, { mean: 7.5, comparison: { above: 0, below: 1, equal: 1 } });
  const blank = nutritionWeek([], new Date(2027, 0, 1), new Date(2027, 0, 1), { calorieGoal: 0, proteinGoal: 0 });
  assert.equal(blank.rows[0].key, '2026-12-28');
  assert.deepEqual(blank.protein, { mean: null, comparison: null });
  console.log('Passed: nutrition week boundaries, recorded zero, missing and future days, separate goals, drilldown and means.');
}
{
  const { workoutExport, trainingCsv } = loadSource(path.join(root, 'src/lib/workout-csv.ts'));
  const workout = { ...current, name: ' =示例,"训练"', note: '合成隐私' };
  const set = { ...loggedSet(current, 'bench', 12.5, 6), id: 'set1', sortOrder: 0, setNumber: 2, rpe: 8.5 };
  const sets = [set, { ...set, id: 'set0', setNumber: 1, kind: 'warmup' },
    { ...set, id: 'set2', sortOrder: 1, unit: 'seconds', exerciseId: 'unknown', reps: 30, weight: 0 },
    { ...set, completed: 0 }, { ...set, workoutId: draft.id }, { ...set, workoutId: earlier.id }];
  const report = (start, end, warmups = false) => workoutExport([workout, draft, earlier], sets,
    [{ id: 'bench', name: '带换行\n的动作' }], start, end, warmups);
  const selected = report('2026-11-02', '2026-11-02');
  assert.deepEqual([selected.sessions, selected.rows.length, selected.error], [1, 2, '']);
  assert.deepEqual(selected.rows.map(r => [r.exercise, r.reps, r.seconds]), [['带换行\n的动作', 6, ''], ['未知动作', '', 30]]);
  assert.equal(report('2026-11-02', '2026-11-02', true).rows[0].kind, '热身组');
  assert.ok(report('2026-02-29', '2026-03-01').error);
  assert.ok(report('2026-11-03', '2026-11-02').error);
  assert.equal(report('2026-11-03', '2026-11-03').sessions, 0);
  const csv = trainingCsv(selected.rows);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.ok(csv.includes(`"' =示例,""训练"""`));
  assert.ok(csv.includes('"带换行\n的动作"'));
  assert.ok(csv.includes('12.5,6,"",8.5\r\n'));
  assert.ok(!csv.includes('合成隐私'));
  console.log('Passed: CSV range validation, local dates, recorded set ordering, seconds, RPE, privacy, UTF-8 BOM and quoted text.');
}

// v3.6: arbitrary session references, a single schedule move and a portioned meal copy.
{
  const { completedSetsByWorkout, compareExerciseWork } = loadSource(path.join(root, 'src/lib/training-comparison.ts'));
  const first = loggedWorkout('reference', 1), second = loggedWorkout('current', 2);
  const bench = loggedSet(first, 'bench', 20, 10);
  const sets = [bench, { ...bench, kind: 'warmup' }, { ...bench, completed: 0 }, { ...bench, reps: 0 },
    loggedSet(first, 'old', 0, 12), loggedSet(second, 'bench', 25, 10), loggedSet(second, 'clock', 50, 20, 'seconds')];
  const indexed = completedSetsByWorkout([first, second], sets);
  const rows = compareExerciseWork(indexed.get(first.id), indexed.get(second.id));
  assert.deepEqual(rows.map(row => row.exerciseId), ['bench', 'clock', 'old']);
  assert.deepEqual(rows[0].reference, { sets: 1, reps: 10, seconds: 0, volume: 200 });
  assert.equal(rows[0].current.volume, 250);
  assert.equal(rows[1].reference, undefined);
  assert.deepEqual(rows[1].current, { sets: 1, reps: 0, seconds: 20, volume: 0 });
  assert.equal(rows[2].current, undefined);
  console.log('Passed: arbitrary session pair, ID-based union, warm-up exclusions, reps and timed work.');
}

{
  const { moveScheduledTraining } = loadSource(path.join(root, 'src/lib/database.ts'));
  const { plusDays } = loadSource(path.join(root, 'src/lib/training-progress.ts'));
  const { db, native } = database();
  await migrate(db);
  const today = localDayKey(new Date()), tomorrow = localDayKey(plusDays(new Date(), 1));
  const past = localDayKey(plusDays(new Date(), -1)), planId = 'starter_push';
  const old = { day: past, planId };
  await insertScheduledTraining(db, past, planId);
  await insertScheduledTraining(db, today, 'starter_pull');
  await insertScheduledTraining(db, tomorrow, planId);
  await assert.rejects(moveScheduledTraining(db, old, tomorrow), /已有同一计划/);
  await assert.rejects(moveScheduledTraining(db, old, past), /请选择/);
  await moveScheduledTraining(db, old, today);
  assert.equal((await readTrainingSchedule(db)).length, 3);
  assert.equal((await readTrainingSchedule(db)).filter(e => e.day === today).length, 2);
  await assert.rejects(moveScheduledTraining(db, old, localDayKey(plusDays(new Date(), 2))), /原安排已变更/);
  const activeId = await startWorkoutFromPlan(db, planId);
  const future = localDayKey(plusDays(new Date(), 3));
  await assert.rejects(moveScheduledTraining(db, { day: today, planId }, future), /训练记录/);
  await db.runAsync('UPDATE workouts SET endedAt = ? WHERE id = ?', new Date().toISOString(), activeId);
  await db.runAsync('UPDATE workout_sets SET completed = 1 WHERE workoutId = ?', activeId);
  await assert.rejects(moveScheduledTraining(db, { day: today, planId }, future), /训练记录/);
  await removeScheduledTraining(db, today, planId);
  await assert.rejects(moveScheduledTraining(db, { day: tomorrow, planId }, today), /训练记录/);
  native.close();
  console.log('Passed: missed-session move, duplicate target, coexisting plans, stale source, started/completed source and completed target protection.');
}

{
  const { copyMeal, scaleFood } = loadSource(path.join(root, 'src/lib/meal-copy.ts'));
  const { db, native } = database();
  await migrate(db);
  for (const [key, calories] of [['a', 210.52], ['b', 120]]) {
    await db.runAsync('INSERT INTO food_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', key, '2025-11-30T12:00:00Z', '早餐', key, '1 碗', calories, 10, 18, 5);
  }
  const original = await db.getAllAsync('SELECT * FROM food_entries ORDER BY id');
  assert.equal(scaleFood(original[0], 1).calories, 210.52);
  assert.equal(scaleFood(original[0], 0.5).calories, 105.3);
  await assert.rejects(copyMeal(db, original, 3, '晚餐', 'invalid'), /请选择/);
  await assert.rejects(copyMeal(db, [original[0], { ...original[1], protein: 50 }], 2, '晚餐', 'stale'), /原餐记录已变更/);
  assert.equal(native.prepare('SELECT COUNT(*) AS n FROM food_entries').get().n, 2);
  await copyMeal(db, original, 1.5, '午餐', 'batch');
  await copyMeal(db, original, 1.5, '午餐', 'batch');
  await assert.rejects(copyMeal(db, original, 0.5, '午餐', 'batch'), /已保存/);
  const saved = await db.getAllAsync('SELECT * FROM food_entries ORDER BY id');
  assert.equal(saved.length, 4);
  assert.deepEqual(saved.slice(0, 2), original);
  assert.deepEqual(saved.slice(2).map(e => [e.meal, e.portion, e.calories, e.protein]), [
    ['午餐', '1.5 × 1 碗', 315.8, 15], ['午餐', '1.5 × 1 碗', 180, 15],
  ]);
  native.close();
  console.log('Passed: meal preview scaling, whole-meal rollback, stable originals, repeated save and target portions.');
}
