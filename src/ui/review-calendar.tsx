import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { Platform, View } from 'react-native';
import { useHistory, useLibrary } from '@/lib/data';
import { saveTextFile } from '@/lib/save-text-file';
import { reviewCsv, reviewSchedule, type trainingReview } from '@/lib/training-review';
import { Button, Card, Txt } from './components';

type Review = NonNullable<ReturnType<typeof trainingReview>>;
type Day = Review['weeks'][number]['days'][number];

export function ReviewDay({ day }: { day: Day }) {
  return <View style={{ gap: 6 }}>
    <Txt variant="bodyStrong">{day.date} · {day.sessions} 场 · {day.sets} 组</Txt>
    {day.entries.map(entry => {
      const date = new Date(entry.startedAt);
      const time = [date.getHours(), date.getMinutes()].map(v => String(v).padStart(2, '0')).join(':');
      return <Button key={entry.id} label={time + ' · ' + entry.name + ' · ' + entry.sets + ' 组'} variant="secondary"
        accessibilityLabel={'查看训练详情 ' + time + ' ' + entry.name}
        onPress={() => router.push({ pathname: '/history/[id]', params: { id: entry.id } })} />;
    })}
    {!day.sessions && <Txt tone="muted">当天没有完成的正式组。</Txt>}
    <Button label="查看当天日历" size="sm" variant="plain"
      onPress={() => router.push({ pathname: '/training-schedule', params: { day: day.date } })} />
  </View>;
}

export function ReviewCalendar({ report, today }: { report: Review; today: Date }) {
  const { plans, schedule } = useLibrary();
  const { workouts, sets } = useHistory();
  const [expanded, setExpanded] = useState(false);
  const [missedOnly, setMissedOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const names = useMemo(() => new Map(plans.map(p => [p.id, p.name])), [plans]);
  const summary = useMemo(() => reviewSchedule(report, schedule, workouts, sets, today), [report, schedule, workouts, sets, today]);
  const rows = missedOnly ? summary.items.filter(row => row.status === '已错过') : summary.items;
  async function download() {
    setBusy(true);
    try {
      await saveTextFile(reviewCsv(report), 'trail-' + report.from + '-' + report.to + '.csv', 'text/csv', '四周训练日历', { temporary: true });
      setMessage(Platform.OS === 'web' ? '已请求下载训练日历。' : '已关闭分享面板。');
    } catch { setMessage('未能导出，请稍后重试。'); }
    finally { setBusy(false); }
  }
  return <Card style={{ gap: 10 }}>
    <Txt variant="bodyStrong">四周排期核对</Txt>
    {summary.items.length ? <>
      <Txt>已完成 {summary.completed} · 已错过 {summary.missed} · 待练或已安排 {summary.upcoming}</Txt>
      <Button label={expanded ? '收起排期' : '查看排期明细'} size="sm" variant="secondary" onPress={() => setExpanded(v => !v)} />
      {expanded && <>
        <Txt variant="caption" tone="muted">按日历中的日期和计划匹配，含已完成的热身组。点开原日期可调整错过的计划。</Txt>
        <Button label={missedOnly ? '显示全部排期' : '只看错过'} variant="plain" size="sm" onPress={() => setMissedOnly(v => !v)} />
        {!rows.length && <Txt tone="muted">这一段没有错过的计划。</Txt>}
        {rows.map(row => <Button key={row.day + '/' + row.planId}
          label={row.day.slice(5) + ' · ' + row.status + ' · ' + (names.get(row.planId) || '原计划')}
          size="sm" variant="secondary" onPress={() => router.push({ pathname: '/training-schedule', params: { day: row.day } })} />)}
      </>}
    </> : <Txt tone="muted">这个时间段没有排期，自由训练仍计入上方统计。</Txt>}
    <Txt variant="caption" tone="muted">导出包含 28 天的日期、观察状态、场次和正式组数，不含训练名称、动作或备注。</Txt>
    <Button label="导出每日汇总 CSV" size="sm" variant="secondary" disabled={busy} onPress={download} />
    {!!message && <Txt accessibilityLiveRegion="polite" tone="muted">{message}</Txt>}
  </Card>;
}
