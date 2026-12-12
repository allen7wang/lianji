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
