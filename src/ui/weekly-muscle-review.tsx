import { Ionicons } from '@expo/vector-icons';
import { useMemo, useState } from 'react';
import { Pressable, View } from 'react-native';
import { localDayKey, mondayOf, plusDays, type TrainingSession } from '@/lib/training-progress';
import { dateLabel, type Exercise, type WeightUnit, type WorkoutSet } from '@/lib/types';
import { formatVolume } from '@/lib/units';
import { buildMuscleReview, type MuscleRow } from '@/lib/weekly-muscle-review';
import { Button, Card, Empty, IconButton, Metric, ProgressTrack, SectionTitle, Segmented, Txt } from './components';
import { makeStyles, space, useTheme } from './theme';

const periods = [{ value: 'current', label: '本期明细' }, { value: 'previous', label: '对照期明细' }] as const;
const changeLabel = (change: number) => change === 0 ? '持平' : `${change > 0 ? '多' : '少'} ${Math.abs(change)} 组`;

export function WeeklyMuscleReview({ sessions, sets, exercises, today, unit, onOpenWorkout }: {
  sessions: TrainingSession[]; sets: WorkoutSet[]; exercises: Exercise[]; today: Date; unit: WeightUnit; onOpenWorkout: (id: string) => void;
}) {
  const s = useStyles();
  const { c } = useTheme();
  const [anchor, setAnchor] = useState<string>();
  const [expanded, setExpanded] = useState<string | null>(null);
  const report = useMemo(() => {
    const week = anchor ? new Date(anchor + 'T12:00:00') : today;
    return buildMuscleReview(sessions, sets, exercises, week, today);
  }, [sessions, sets, exercises, anchor, today]);
  const currentWeek = report.start === localDayKey(mondayOf(today));
  function moveWeek(next?: Date) {
    setExpanded(null);
    setAnchor(next && localDayKey(next));
  }
  return <>
    <Card style={s.card}>
      <View style={s.controls}>
        <IconButton icon="chevron-back" label="上一周周报" disabled={!report.hasEarlier} onPress={() => moveWeek(plusDays(report.monday, -7))} />
        <View style={s.period}>
          <Txt variant="title3" accessibilityRole="header">{currentWeek ? '本周' : '所选周'}工作组</Txt>
          <Txt variant="caption" tone="muted" accessibilityLiveRegion="polite">{report.start} 至 {report.end.slice(0, 4) === report.start.slice(0, 4) ? report.end.slice(5) : report.end}</Txt>
        </View>
        <IconButton icon="chevron-forward" label="下一周周报" disabled={currentWeek} onPress={() => moveWeek(plusDays(report.monday, 7))} />
      </View>
      <View style={s.metrics}>
        <Metric value={String(report.counts.current)} label="本期工作组" accent />
        <Metric value={String(report.counts.previous)} label="上周同期工作组" />
      </View>
      <Txt variant="caption" tone="muted">对照期 {report.previousStart} 至 {report.previousEnd}</Txt>
      {!currentWeek && <Button label="回到本周" size="sm" variant="plain" onPress={() => moveWeek()} />}
    </Card>
    {!report.rows.length ? <Empty icon="barbell-outline" title="两期都没有工作组" subtitle="保存包含已完成工作组的训练后，这里会按动作部位汇总。" /> : <>
      <SectionTitle title="工作组分布" caption="每个已完成工作组按动作库中的部位计一次。占比以本期工作组为分母，点选部位可查看来源。" />
      <Card style={s.table}>
        {report.rows.map((row, index) => {
          const open = row.muscle === expanded;
          const share = report.counts.current ? row.current.count / report.counts.current : 0;
          return <View key={row.muscle} style={index > 0 && s.divider}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
              accessibilityLabel={`${row.muscle}，本期 ${row.current.count} 组，对照期 ${row.previous.count} 组，查看明细`}
              onPress={() => setExpanded(open ? null : row.muscle)} style={({ pressed }) => [s.group, pressed && s.pressed]}>
              <View style={s.row}>
                <Txt variant="title3" style={s.flex}>{row.muscle}</Txt>
                <Txt variant="bodyStrong">{row.current.count} 组</Txt>
                <Ionicons name={open ? 'chevron-up' : 'chevron-down'} color={c.textMuted} size={16} />
              </View>
              <ProgressTrack value={share} tone="data" />
              <Txt variant="caption" tone="muted">{report.counts.current ? `本期占 ${Math.round(100 * share)}% · ` : ''}上周同期 {row.previous.count} 组 · {changeLabel(row.current.count - row.previous.count)}</Txt>
            </Pressable>
            {open && <MuscleSources row={row} unit={unit} onOpenWorkout={onOpenWorkout} />}
          </View>;
        })}
      </Card>
    </>}
  </>;
}

function MuscleSources({ row, unit, onOpenWorkout }: { row: MuscleRow; unit: WeightUnit; onOpenWorkout: (id: string) => void }) {
  const s = useStyles();
  const [period, setPeriod] = useState<'current' | 'previous'>(row.current.count ? 'current' : 'previous');
  const sources = [...row[period].sources.values()].sort((a, b) => Date.parse(b.workout.startedAt) - Date.parse(a.workout.startedAt));
  return <View style={s.sources}>
    <Segmented accessibilityLabel={`${row.muscle}的训练来源`} options={periods} value={period} onChange={setPeriod} />
    {!sources.length && <Txt variant="caption" tone="muted">此期间没有该部位的工作组。</Txt>}
    {sources.map(({ workout, exercises }) => <View key={workout.id} style={s.source}>
      <Txt variant="bodyStrong">{workout.name}</Txt>
      <Txt variant="caption" tone="muted">{dateLabel(workout.startedAt)}</Txt>
      {[...exercises].map(([id, work]) => <View key={id} style={{ gap: 2 }}>
        <Txt>{work.name} · {work.sets} 组</Txt>
        <Txt variant="caption" tone="muted">{[
          work.reps > 0 && `${work.reps} 次`,
          work.volume > 0 && `容量 ${formatVolume(work.volume, unit)} ${unit} × 次`,
          work.seconds > 0 && `计时 ${work.seconds} 秒`,
        ].filter(Boolean).join(' · ')}</Txt>
      </View>)}
      <Button label="查看训练记录" accessibilityLabel={`查看${workout.name}的训练记录`} variant="secondary" size="sm" onPress={() => onOpenWorkout(workout.id)} />
    </View>)}
  </View>;
}

const useStyles = makeStyles(c => ({
  card: { gap: space.md },
  flex: { flex: 1 },
  controls: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  period: { flex: 1, alignItems: 'center', gap: space.xs },
  metrics: { flexDirection: 'row', gap: space.md, paddingTop: space.sm },
  table: { paddingVertical: 0 },
  group: { gap: space.sm, paddingVertical: space.lg },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  divider: { borderTopWidth: 1, borderTopColor: c.border },
  pressed: { opacity: 0.7 },
  sources: { gap: space.md, paddingBottom: space.lg },
  source: { gap: space.sm, borderLeftWidth: 2, borderLeftColor: c.dataSoft, paddingLeft: space.md },
}));
