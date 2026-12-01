import { useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { useActions, useHistory, useLibrary } from '@/lib/data';
import { latestPlanSessions, planLoadReviews, type LoadReview } from '@/lib/plan-load-review';
import { formatWeight } from '@/lib/units';
import { Button, Card, SectionTitle, Txt } from './components';

const reasons = {
  increase: '本次所有工作组均达到计划目标',
  hold: '本次未达计划目标',
  deload: '同计划连续两次未达当前目标',
};

export function PlanLoadReview({ workoutId, planId }: { workoutId: string; planId: string }) {
  const { exercises, plans, planItems, preferences: { weightUnit } } = useLibrary();
  const { workouts, sets } = useHistory();
  const { applyPlanLoad } = useActions();
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const plan = plans.find(p => p.id === planId);
  const sessions = useMemo(() => latestPlanSessions(workouts, planId), [workouts, planId]);
  const isLatest = sessions[0]?.id === workoutId;
  const rows = useMemo(() => {
    if (!expanded || !isLatest) return [];
    return planLoadReviews(planItems.filter(item => item.planId === planId), sets.filter(s => s.workoutId === workoutId),
      sets.filter(s => s.workoutId === sessions[1]?.id), exercises, weightUnit);
  }, [expanded, isLatest, planItems, planId, sets, workoutId, sessions, exercises, weightUnit]);
  if (!plan || !isLatest) return null;
  async function accept(row: LoadReview) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(row.itemId);
    setError('');
    try {
      await applyPlanLoad(workoutId, row);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '未能更新计划，请重试。');
    } finally {
      inFlight.current = false;
      setPending('');
    }
  }
  if (!expanded) return <Button label="复盘下次计划重量" icon="barbell-outline" variant="secondary" onPress={() => setExpanded(true)} />;
  return <>
    <SectionTitle title="下次计划重量" action="收起" onAction={() => setExpanded(false)}
      caption={`逐项更新「${plan.name}」，下次从该计划开练时生效。`} />
    {!rows.length && <Txt tone="muted">还没有可调整的动作。需要计划中有对应的按次动作，且本次至少完成一组有重量的工作组。</Txt>}
    {rows.map(row => {
      const name = exercises.find(e => e.id === row.exerciseId)?.name;
      const current = formatWeight(row.currentWeight, weightUnit);
      const suggested = formatWeight(row.weight, weightUnit);
      return <Card key={row.itemId} style={{ gap: 10 }}>
        <Txt variant="title3">{name}</Txt>
        <Txt variant="caption" tone="muted">{reasons[row.action]}。计划 {row.targetSets} 组 × {row.targetReps} 次，本次达标 {row.qualifyingSets} 组。</Txt>
        <Txt variant="caption" tone="muted">已完成负重工作组的最低重量为 {formatWeight(row.baseline, weightUnit)}。</Txt>
        <View style={{ gap: 2 }}>
          <Txt variant="caption" tone="muted">当前计划 {current}</Txt>
          <Txt variant="bodyStrong">下次建议 {suggested}</Txt>
        </View>
        {current === suggested ? <Txt tone="success" accessibilityLiveRegion="polite">计划已是此重量</Txt> :
          <Button label={pending === row.itemId ? '正在更新…' : `将${name}更新为 ${suggested}`} size="sm" variant="secondary"
            disabled={!!pending} onPress={() => { void accept(row); }} />}
      </Card>;
    })}
    {error && <Txt accessibilityRole="alert" tone="danger">{error}</Txt>}
  </>;
}
