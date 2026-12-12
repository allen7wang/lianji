import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { Platform, Pressable, View } from 'react-native';
import { useTrailPro } from '@/lib/commerce';
import { useHistory, useLibrary } from '@/lib/data';
import { saveCardImage } from '@/lib/save-card-image';
import { trainingReview, type ReviewPeriod } from '@/lib/training-review';
import { useTrainingDate } from '@/lib/use-training-date';
import { Button, Card, Empty, Header, Metric, Page, SectionTitle, Segmented, Txt } from '@/ui/components';
import { useTheme } from '@/ui/theme';
import { ReviewCalendar, ReviewDay } from '@/ui/review-calendar';
import { PilotProgress } from '@/ui/pilot-progress';
import WorkoutCardCanvas from '@/ui/workout-card-canvas';

const periods = [{ value: 'recent', label: '最近 28 天' }, { value: 'first', label: '首练起 28 天' }] as const;
const change = (n: number) => n > 0 ? '+' + n : String(n);

export default function TrainingReview() {
  const [period, setPeriod] = useState<ReviewPeriod>('recent');
  const { ready } = useLibrary();
  const { workouts, sets } = useHistory();
  const today = useTrainingDate();
  const first = useMemo(() => trainingReview(workouts, sets, today, 'first'), [workouts, sets, today]);
  const report = useMemo(() => period === 'first' ? first : trainingReview(workouts, sets, today, period), [workouts, sets, today, period, first]);
  const [selected, setSelected] = useState('');
  const dayDetail = report?.weeks.flatMap(week => week.days).find(d => d.date === selected);
  const { c } = useTheme();
  const { status } = useTrailPro();
  const access = status === 'preview' || status === 'owned';
  return <Page>
    <Header title="四周训练回顾" onBack={() => router.canGoBack() ? router.back() : router.replace('/me')} />
    {!ready ? <Txt tone="muted">正在读取训练记录…</Txt> : !report ?
      <Empty title="从第一组开始" icon="calendar-outline" subtitle="保存至少一个已完成的正式组，这里就会显示你的四周节奏。"
        action="定制首周训练" onAction={() => router.push({ pathname: '/program-builder', params: { mode: 'starter' } })} />
      : <>
        <Segmented accessibilityLabel="统计窗口" options={periods} value={period} onChange={next => { setSelected(''); setPeriod(next); }} />
        <Card variant="soft" style={{ gap: 14 }}>
          <Txt tone="muted" variant="caption">{report.from} 至 {report.to}</Txt>
          <View style={{ flexDirection: 'row', gap: 4 }}>
            <Metric label="训练天数" unit="天" value={String(report.activeDays)} accent />
            <Metric label="训练场次" unit="次" value={String(report.sessions)} />
            <Metric label="正式组数" unit="组" value={String(report.sets)} />
          </View>
          {report.weeks.map((week, i) => <View key={week.days[0].date} style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' }}>
              <Txt variant="bodyStrong">第 {i+1} 周 · {week.days[0].date.slice(5)}</Txt>
              <Txt variant="caption" tone="muted">{week.observed ? week.activeDays + ' 天 · ' + week.sets + ' 组' : '暂无数据'}</Txt>
            </View>
            <View style={{ flexDirection: 'row', gap: 4 }}>
              {week.days.map(day => <Pressable key={day.date} accessibilityRole="button" disabled={!day.observed}
                accessibilityState={{ selected: selected === day.date, disabled: !day.observed }}
                onPress={() => setSelected(day.date === selected ? '' : day.date)}
                accessibilityLabel={day.date + (day.observed ? '，完成 ' + day.sets + ' 组' : '，不在观察期')}
                style={{ flex: 1, paddingVertical: 6, borderRadius: 8, borderWidth: 1,
                  borderColor: selected === day.date ? c.text : day.observed ? 'transparent' : c.border,
                  backgroundColor: day.sessions ? c.accent : day.observed ? c.surface : 'transparent' }}>
                <Txt variant="caption" tone={day.sessions ? 'onAccent' : 'muted'} style={{ textAlign: 'center' }}>{day.observed ? day.sets : '–'}</Txt>
              </Pressable>)}
            </View>
          </View>)}
          <Txt variant="caption" tone="muted">点日期格查看当天训练。每格为当天完成的正式组数。橙色为训练日，短横线为首练前或未来日期。按本地开始日期统计。</Txt>
          {dayDetail && <ReviewDay day={dayDetail} />}
          {period === 'first' && <Txt variant="bodyStrong">{report.fourthWeek === null ? '首个 28 天尚未结束' : report.fourthWeek ? '第四周仍在坚持' : '第四周没有训练记录'}</Txt>}
        </Card>
        <ReviewCalendar key={period} report={report} today={today} />
        <SectionTitle title="进阶复盘" caption={status === 'preview' ? 'Pro 体验 · 当前免费开放' : '练迹 Pro'} />
        {access ? <>
          <Card style={{ gap: 8 }}>
            {report.previous ? <>
              <Txt variant="bodyStrong">对比前 28 天</Txt>
              <Txt variant="caption" tone="muted">{report.previous.from} 至 {report.previous.to}</Txt>
              <Txt>训练天数 {change(report.activeDays - report.previous.activeDays)} 天 · 正式组 {change(report.sets - report.previous.sets)} 组</Txt>
            </> : <Txt tone="muted">首练满 56 个自然日后，在「最近 28 天」可对比上个周期。</Txt>}
            <Txt>至少训练两天的周数　{report.weeks.filter(w => w.activeDays >= 2).length} / 4</Txt>
            <Txt variant="caption" tone="muted">成果卡仅含汇总，不含日期、姓名、动作、体重、训练备注或账号。</Txt>
          </Card>
          {!!report.activeDays && <WorkoutCardCanvas card={report.card} web={Platform.OS === 'web'}
            onSave={async image => saveCardImage(image, '四周回顾')} dom={{ matchContents: true, scrollEnabled: false }} />}
        </> : <Txt tone="muted">查看前后两个周期的变化，导出适合分享的四周成果卡。</Txt>}
        {status !== 'owned' && <Button label={status === 'preview' ? '反馈 Pro 体验' : '查看 Pro 与恢复购买'} variant="secondary" onPress={() => router.push('/pro-survey')} />}
        <Button label="安排下次训练" icon="calendar-outline" onPress={() => router.push('/training-schedule')} />
      </>}
    {ready && status === 'preview' && <PilotProgress first={first} today={today} />}
  </Page>;
}
