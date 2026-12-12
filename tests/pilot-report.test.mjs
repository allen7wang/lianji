import { test } from 'node:test';
import assert from 'node:assert/strict';
import { report } from '../scripts/pilot-report.mjs';

const row = { schema: 'trail.pro.survey.v1', offerCNY: 68, choice: '愿意买断', benefit: '成果卡分享' };
test('missing observations are excluded, voluntary responses count per file', () => {
  const mature = { ...row, firstFourWeeks: { activeDays: [1, 0, 0, 2], week4Return: true } };
  const output = report([row, mature]);
  assert.ok(output.includes('2/2 (100.0%)'));
  assert.ok(output.includes('1/1 (100.0%)'));
  assert.ok(output.includes('—'));
  assert.ok(!output.includes('NaN'));
});
test('rejects extra private fields and invalid prices without echoing them', () => {
  const output = report([row, null, { ...row, details: 'sensitive' }, { ...row, offerCNY: 999 }]);
  assert.ok(output.includes('有效 1 份，跳过 3 份'));
  assert.ok(!output.includes('sensitive'));
});

test('pilot progress keeps legacy questionnaires, old history and immature windows separate', () => {
  const schema = 'trail.pilot.progress.v1';
  const fresh = { schema, cohort:'new', secondSession:true, secondDay:false, week4Return:null };
  const output = report([
    fresh, { ...fresh, secondSession:null, secondDay:null }, { ...fresh, secondDay:true, week4Return:false },
    { schema, cohort:'history' }, { schema, cohort:'notStarted' },
    { ...row, firstFourWeeks:{activeDays:[2,0,1,1],week4Return:true} },
    { ...fresh, secondSession:false, secondDay:true }, { ...fresh, extra:'private' },
    { ...fresh, secondSession:null, secondDay:null, week4Return:true }, { ...fresh, cohort:'history' },
  ]);
  assert.match(output, /有效 6 份，跳过 4 份/);
  assert.match(output, /新学员 3 份，含旧记录 1 份，尚无有效首练 1 份/);
  assert.match(output, /首周第二场　2\/2 .*观察中 1 份/);
  assert.match(output, /首周至少两天训练　1\/2/);
  assert.match(output, /第 22–28 天复练　0\/1 .*观察中 2 份/);
  assert.doesNotMatch(output, /private|NaN/);
});
