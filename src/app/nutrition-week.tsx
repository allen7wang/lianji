import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { space } from '@/ui/theme';
import { useLibrary, useWellness } from '@/lib/data';
import { nutritionWeek } from '@/lib/nutrition-week';
import { plusDays } from '@/lib/training-progress';
import { useTrainingDate } from '@/lib/use-training-date';
import { Button, Card, Header, ListRow, Page, SectionTitle, Sheet, Txt } from '@/ui/components';

const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

export default function NutritionWeek() {
  const { preferences, ready } = useLibrary();
  const { foodEntries } = useWellness();
  const today = useTrainingDate();
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState('');
  const week = useMemo(() => nutritionWeek(foodEntries, plusDays(today, offset * 7), today, preferences),
    [foodEntries, offset, today, preferences]);
  const day = week.rows.find(row => row.key === selected);
  const metrics = [
    { label: '热量', unit: '千卡', goal: preferences.calorieGoal, ...week.calories },
    { label: '蛋白质', unit: 'g', goal: preferences.proteinGoal, ...week.protein },
  ];
  return <Page>
    <Header title="饮食周报" onBack={() => router.canGoBack() ? router.back() : router.replace('/nutrition')} />
    <Card variant="data" style={{ gap: space.md }}>
      <SectionTitle title={week.rows[0].key + ' 至 ' + week.rows[6].key.slice(5)} />
      <Txt variant="title3">{ready ? `已记录 ${week.logged} / ${week.elapsed} 天` : '正在读取本机记录'}</Txt>
      <Txt variant="caption" tone="muted">日均和目标对照只计有记录的日期，均按当前每日目标回看。</Txt>
      {metrics.map(metric => <View key={metric.label} style={{ gap: space.xs }}>
        <Txt variant="bodyStrong">{metric.label}日均 · {metric.mean === null ? '—' : `${metric.mean} ${metric.unit}`}</Txt>
        <Txt variant="caption" tone="muted">{metric.comparison
          ? `目标 ${metric.goal} ${metric.unit} · 低于 ${metric.comparison.below} 天 · 持平 ${metric.comparison.equal} 天 · 高于 ${metric.comparison.above} 天`
          : '未设置每日目标'}</Txt>
      </View>)}
    </Card>
    <SectionTitle title="逐日记录" />
    <Card>{week.rows.map((row, index) => <ListRow key={row.key} title={`${weekdays[index]} · ${row.key.slice(5)}`}
      subtitle={row.future ? '尚未到来' : row.entries.length ? `${row.totals.calories} 千卡 · 蛋白质 ${row.totals.protein} g · ${row.entries.length} 项` : '未记录'}
      onPress={row.entries.length ? () => setSelected(row.key) : undefined} />)}</Card>
    <Button label="上一周" variant="secondary" disabled={!week.hasEarlier} onPress={() => setOffset(value => value - 1)} />
    <Button label="下一周" variant="secondary" disabled={offset === 0} onPress={() => setOffset(value => value + 1)} />
    {offset !== 0 ? <Button label="回到本周" variant="plain" onPress={() => setOffset(0)} /> : null}
    <Sheet visible={!!day} title={day?.key ?? '当日记录'} onClose={() => setSelected('')}>
      {day?.entries.map(entry => <ListRow key={entry.id} title={entry.name}
        subtitle={`${entry.meal || '其他'} · ${entry.portion} · ${entry.calories} 千卡 · 蛋白质 ${entry.protein} g`} />)}
    </Sheet>
  </Page>;
}
