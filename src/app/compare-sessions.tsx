import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { useHistory, useLibrary } from '@/lib/data';
import { compareExerciseWork, completedSetsByWorkout } from '@/lib/training-comparison';
import { formatVolume, kgToLb } from '@/lib/units';
import { calendarDate, isCalendarDay, type Workout, type WeightUnit } from '@/lib/types';
import { Button, Card, Empty, Field, Header, ListRow, Page, SectionTitle, Txt } from '@/ui/components';

type Work = NonNullable<ReturnType<typeof compareExerciseWork>[number]['current']>;
const stamp = ({ startedAt }: Workout) => isCalendarDay(startedAt)
  ? calendarDate(startedAt).toLocaleDateString('zh-CN')
  : new Date(startedAt).toLocaleString('zh-CN', { hour12: false });
function summary(row: Work | undefined, unit: WeightUnit) {
  if (!row) return '无工作组';
  return [`${row.sets} 组`, row.reps && `${row.reps} 次`, row.seconds && `${row.seconds} 秒`,
    row.volume && `${formatVolume(row.volume, unit)} ${unit} × 次`].filter(Boolean).join(' · ');
}

function difference(before: Work | undefined, after: Work | undefined, unit: WeightUnit) {
  if (!before) return '仅本次记录';
  if (!after) return '仅参照记录';
  const volume = after.volume - before.volume;
  const changes = [
    { value: after.sets - before.sets, suffix: '组' },
    { value: after.reps - before.reps, suffix: '次' },
    { value: after.seconds - before.seconds, suffix: '秒' },
    { value: Math.round((unit === 'kg' ? volume : kgToLb(volume)) * 10) / 10, suffix: unit + ' × 次' },
  ].filter(change => change.value);
  return changes.length ? '变化 · ' + changes.map(({ value, suffix }) => `${value > 0 ? '+' : ''}${value} ${suffix}`).join(' · ') : '持平';
}

export default function CompareSessions() {
  const { id, referenceId } = useLocalSearchParams<{ id?: string; referenceId?: string }>();
  const { ready, exercises, preferences: { weightUnit } } = useLibrary();
  const { workouts, sets } = useHistory();
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(20);
  const index = useMemo(() => completedSetsByWorkout(workouts.filter(w => w.endedAt), sets), [workouts, sets]);
  const current = workouts.find(w => w.id === id && index.get(w.id)?.length);
  const others = workouts.filter(w => w.id !== id && index.get(w.id)?.length);
  const reference = others.find(w => w.id === referenceId);
  const query = search.trim().toLowerCase();
  const matches = query ? others.filter(w => [w.name, w.note, stamp(w)].join(' ').toLowerCase().includes(query)) : others;
  const back = () => router.canGoBack() ? router.back() : router.replace('/history');
  return <Page>
    <Header title="训练对照" onBack={back} />
    {!ready ? <Txt>正在读取训练…</Txt> : !current ? <Empty icon="albums-outline" title="当前训练没有可对照的工作组" subtitle="请从已保存的训练详情进入。" /> : <>
      <Card variant="soft"><Txt variant="caption" tone="muted">本次训练</Txt><Txt variant="title2">{current.name}</Txt><Txt>{stamp(current)}</Txt></Card>
      {reference ? <>
        <SectionTitle title="参照训练" action="更换参照" onAction={() => router.setParams({ referenceId: undefined })} />
        <Card><Txt variant="title3">{reference.name}</Txt><Txt>{stamp(reference)}</Txt></Card>
        <SectionTitle title="逐动作对照" caption="统计已完成工作组，按实际记录的次数或秒数显示。" />
        {compareExerciseWork(index.get(reference.id)!, index.get(current.id)!).map(row => <Card key={row.exerciseId} style={{ gap: 6 }}>
          <Txt variant="title3">{exercises.find(e => e.id === row.exerciseId)?.name ?? '未知动作'}</Txt>
          <Txt tone="muted">参照 · {summary(row.reference, weightUnit)}</Txt>
          <Txt>本次 · {summary(row.current, weightUnit)}</Txt>
          <Txt variant="caption" tone="accent">{difference(row.reference, row.current, weightUnit)}</Txt>
        </Card>)}
      </> : <>
        <SectionTitle title="选择参照训练" />
        {others.length > 0 && <Field label="搜索参照记录" placeholder="训练名称、日期或笔记" value={search} onChangeText={value => { setSearch(value); setLimit(20); }} />}
        {matches.length ? <Card>{matches.slice(0, limit).map(w => <ListRow key={w.id} title={w.name} subtitle={`${stamp(w)} · ${index.get(w.id)!.length} 组${w.note ? ' · ' + w.note : ''}`}
          onPress={() => router.setParams({ referenceId: w.id })} />)}</Card> :
          <Empty icon="search-outline" title={others.length ? '没有匹配的记录' : '还需要另一场训练'} subtitle={others.length ? '试试其他名称或日期。' : '保存另一场含工作组的训练后，就能逐动作对照。'} />}
        {matches.length > limit && <Button label="显示更多记录" variant="secondary" onPress={() => setLimit(value => value + 20)} />}
      </>}
    </>}
  </Page>;
}
