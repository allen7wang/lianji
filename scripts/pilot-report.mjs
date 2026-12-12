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

export function report(values) {
  const valid = values.map(parse).filter(Boolean);
  const lines = [
    '# 练迹 Pro体验反馈',
    '',
    '有效 ' + valid.length + ' 份，跳过 ' + (values.length - valid.length) + ' 份。每份文件计一次，未按用户去重。',
    '自愿反馈有选择偏差。购买意愿仅统计明确作答的样本，不能代表实际购买转化。第四周回访仅统计自愿附上且观察满四周的反馈。无分母时显示 —。',
    '',
    '| 试价 | 反馈 | ' + choices.join(' | ') + ' | 正向意愿 | 第四周回访 |',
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
