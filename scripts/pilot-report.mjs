// Run locally on a dedicated folder of voluntarily shared JSON responses.
// Do not import this module in the application or upload the raw files.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const only = (x, keys) => !!x && typeof x === 'object' && !Array.isArray(x)
  && Object.keys(x).every(key => keys.includes(key));
const rate = (n, total) => total ? n + '/' + total + ' (' + (n * 100 / total).toFixed(1) + '%)' : '—';

const prices = [68,98];
const choices = ['愿意买断', '还要考虑', '暂不购买'];
const benefits = ['四周对照', '成果卡分享', '都不需要'];

function parse(value) {
  if (!only(value, ['schema', 'offerCNY', 'choice', 'benefit', 'firstFourWeeks']) ||
      value.schema !== 'trail.pro.survey.v1' || !prices.includes(value.offerCNY) ||
      !choices.includes(value.choice) || !benefits.includes(value.benefit)) return null;
  const stats = value.firstFourWeeks;
  if (stats !== undefined) {
    if (!only(stats, ['activeDays', 'week4Return'])) return null;
    const { activeDays: weeks, week4Return: back } = stats;
    if (!Array.isArray(weeks) || weeks.length !== 4 || !weeks[0] ||
        !weeks.every((n,i) => n === null || (Number.isInteger(n) && n >= 0 && n <= 7 && (!i || weeks[i-1] !== null))) ||
        (back !== null && (weeks[3] === null || back !== (weeks[3] > 0)))) return null;
  }
  return { price: value.offerCNY, answer: value.choice, back: stats?.week4Return, benefit: value.benefit };
}

function progress(value) {
  if (value?.schema !== 'trail.pilot.progress.v1') return false;
  const fields = ['schema', 'cohort'];
  if (value.cohort === 'history' || value.cohort === 'notStarted') return only(value, fields);
  const results = ['secondSession', 'secondDay', 'week4Return'];
  return value.cohort === 'new' && only(value, [...fields, ...results]) &&
    results.every(key => value[key] === null || typeof value[key] === 'boolean') &&
    (value.secondSession === null) === (value.secondDay === null) &&
    (!value.secondDay || value.secondSession) &&
    (value.week4Return === null || value.secondSession !== null);
}

export function report(values) {
  const valid = values.map(parse).filter(Boolean);
  const pilot = values.filter(progress);
  const current = pilot.filter(row => row.cohort === 'new');
  const completed = key => current.filter(row => row[key] !== null);
  const measure = key => {
    const rows = completed(key);
    return rate(rows.filter(row => row[key]).length, rows.length) + '，观察中 ' + (current.length - rows.length) + ' 份';
  };
  const count = valid.length + pilot.length;
  const lines = [
    '# 练迹试点与意愿反馈',
    '',
    '有效 ' + count + ' 份，跳过 ' + (values.length - count) + ' 份。每份文件计一次，未按用户去重。',
    '',
    '## 自愿复练反馈',
    '',
    '新学员 ' + current.length + ' 份，含旧记录 ' + pilot.filter(row => row.cohort === 'history').length +
      ' 份，尚无有效首练 ' + pilot.filter(row => row.cohort === 'notStarted').length + ' 份。',
    '首周第二场　' + measure('secondSession'),
    '首周至少两天训练　' + measure('secondDay'),
    '第 22–28 天复练　' + measure('week4Return'),
    '各项只统计已满对应窗口的新学员文件。同日多场仅算一天。旧版问卷无试点起点，独立列示。',
    '',
    '## Pro 意愿问卷',
    '',
    '自愿反馈有选择偏差。购买意愿仅统计明确作答的样本，不能代表实际购买转化。第四周回访仅统计自愿附上且观察满四周的反馈。无分母时显示 —。',
    '',
    '| 试价 | 反馈 | ' + choices.join(' | ') + ' | 正向意愿 | 问卷附带第四周回访 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const price of prices) {
    const group = valid.filter(r => r.price === price);
    const answered = group.filter(r => r.answer !== null);
    const mature = group.filter(r => typeof r.back === 'boolean');
    const counts = choices.map(c => answered.filter(r => r.answer === c).length);
    lines.push('| ' + ['¥' + price, group.length, ...counts, rate(counts[0], answered.length),
      rate(mature.filter(r => r.back).length, mature.length)].join(' | ') + ' |');
  }
  lines.push('', '最关注的权益　' + benefits.map(b => b + ' ' + valid.filter(r => r.benefit === b).length + ' 份').join('，'));
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw new Error();
    const dir = process.argv[2];
    const items = readdirSync(dir, { withFileTypes: true })
      .filter(item => item.isFile() && /\.json$/i.test(item.name))
      .map(item => {
        try {
          const file = join(dir, item.name);
          if (statSync(file).size > 8192) return null;
          return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        } catch { return null; }
      });
    console.log(report(items));
  } catch {
    console.error('用法：node scripts/pilot-report.mjs <仅含匿名反馈的本机目录>');
    process.exitCode = 1;
  }
}
