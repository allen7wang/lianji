import { router } from 'expo-router';
import { useMemo } from 'react';
import { useHistory, useLibrary } from '@/lib/data';
import { programAdherence } from '@/lib/program-calendar';
import { localDayKey } from '@/lib/training-progress';
import { completedScheduleWorkouts, scheduleKey } from '@/lib/training-schedule';
import { useTrainingDate } from '@/lib/use-training-date';
import { Button, Card, Empty, Header, Page, ProgressTrack, Txt } from '@/ui/components';

export default function ProgramProgress() {
  const { ready, schedule, plans } = useLibrary();
  const { workouts, sets } = useHistory();
  const today = useTrainingDate();
  const { done, groups } = useMemo(() => {
    const done = completedScheduleWorkouts(workouts, sets);
    return { done, groups: programAdherence(schedule, new Set(done.keys()), localDayKey(today)) };
  }, [workouts, sets, schedule, today]);
  return <Page>
    <Header title="计划执行" subtitle="按模板汇总日历安排。当天按计划保存至少一组，即计为完成一次。" onBack={() => router.canGoBack() ? router.back() : router.replace('/history')} />
    {!ready ? <Txt tone="muted">正在加载训练安排…</Txt> : !groups.length ? <Empty icon="calendar-outline" title="还没有模板排期" subtitle="把一套模板排入日历后，可以在这里追踪每次训练。" /> : null}
    {groups.map(({ program, firstDay, lastDay, total, done: count, missed, next, lastDone }) => {
      const lastWorkout = lastDone && done.get(scheduleKey(lastDone));
      return <Card key={program.id} style={{ gap: 12 }}>
        <Txt variant="title2">{program.name}</Txt>
        <Txt variant="caption" tone="muted">{firstDay} 至 {lastDay}</Txt>
        <Txt variant="number">已完成 {count} / {total} 次</Txt>
        <ProgressTrack value={count / total} tone="success" />
        <Txt tone="muted">待练 {total - count - missed} 次 · 已错过 {missed} 次</Txt>
        {next && <>
          <Txt>下一次 · {next.day} · {plans.find(p => p.id === next.planId)?.name}</Txt>
          <Button label="查看下一次安排" variant="secondary" onPress={() => router.push({ pathname: '/training-schedule', params: { day: next.day } })} />
        </>}
        {lastWorkout && <Button label="查看最近完成记录" variant="plain" onPress={() => router.push({ pathname: '/history/[id]', params: { id: lastWorkout.id } })} />}
      </Card>;
    })}
    <Button label="编排训练日历" icon="calendar-outline" onPress={() => router.push('/program-builder')} />
  </Page>;
}
