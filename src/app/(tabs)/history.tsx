import { Ionicons } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, Text, View } from 'react-native';
import { useLibrary, useHistory } from '@/lib/data';
import { buildTrainingProgress, buildWeeklyTrainingActivity, localDayKey, mondayOf, plusDays, workoutDayKey, type TrainingSession } from '@/lib/training-progress';
import { formatVolume } from '@/lib/units';
import { filterHistorySessions, historyExerciseIndex } from '@/lib/history-search';
import { toDisplayWeight } from '@/ui/set-display';
import { dateLabel, durationLabel, workoutStartLabel } from '@/lib/types';
import { useTrainingDate } from '@/lib/use-training-date';
import { Button, Card, Empty, Field, Header, Metric, Page, SectionTitle, Segmented } from '@/ui/components';
import { makeStyles, useTheme, space } from '@/ui/theme';
import { TrainingCalendar, type CalendarDay } from '@/ui/training-progress-calendar';
import { TrainingProgressChart } from '@/ui/training-progress-chart';
import { ExerciseProgressView } from '@/ui/training-progress-exercise';
import { WeeklyTrainingGoal } from '@/ui/weekly-training-goal';
import { WeeklyMuscleReview } from '@/ui/weekly-muscle-review';

type ProgressView = 'calendar' | 'exercise' | 'muscle';
type Period = 'week' | 'month' | 'all';
const views = [{ value: 'calendar', label: '训练日历' }, { value: 'exercise', label: '动作进步' }, { value: 'muscle', label: '部位周报' }] as const;
const periods = [{ value: 'week', label: '周' }, { value: 'month', label: '月' }, { value: 'all', label: '全部' }] as const;


function periodStart(date: Date, period: Exclude<Period, 'all'>) {
  return period === 'week' ? mondayOf(date) : new Date(date.getFullYear(), date.getMonth(), 1, 12);
}

function adjacentPeriod(start: Date, period: Exclude<Period, 'all'>, step: -1 | 1) {
  return period === 'week' ? plusDays(start, step * 7) : new Date(start.getFullYear(), start.getMonth() + step, 1, 12);
}

function periodLabel(start: Date, period: Exclude<Period, 'all'>) {
  if (period === 'month') return `${start.getFullYear()}年${start.getMonth() + 1}月`;
  const end = plusDays(start, 6);
  return [start, end].map(date => date.toLocaleDateString('zh-CN')).join(' – ');
}

function openWorkout(id: string) {
  router.push({ pathname: '/history/[id]', params: { id } });
}

function timedLabel(totalSeconds: number) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours} 小时`, minutes % 60 && `${minutes % 60} 分`, seconds && `${seconds} 秒`].filter(Boolean).join(' ');
}

export default function History() {
  const styles = useStyles();
  const { c } = useTheme();
  const { ready, exercises, preferences: { weightUnit } } = useLibrary();
  const { workouts, sets: workoutSets } = useHistory();
  const { exerciseId: requested } = useLocalSearchParams<{ exerciseId?: string | string[] }>();
  const requestedId = Array.isArray(requested) ? requested[0] : requested;
  const [view, setView] = useState<ProgressView>('calendar');
  const [exerciseId, setExerciseId] = useState<string>();
  const [period, setPeriod] = useState<Period>('month');
  const [anchor, setAnchor] = useState<string>();
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const today = useTrainingDate();
  const focusDate = anchor ? new Date(anchor + 'T12:00:00') : today;
  const currentView = requestedId ? 'exercise' : view;
  const selectedExerciseId = requestedId || exerciseId;

  // Resuming in another time zone can move past sessions across days even if today's date is unchanged.
  const { sessions, byExercise, weeks } = useMemo(() => {
    const progress = buildTrainingProgress(workouts, workoutSets);
    return { ...progress, weeks: buildWeeklyTrainingActivity(progress.sessions, today) };
  }, [workouts, workoutSets, today]);
  // A restore can move the last record off a selected day, even into another week.
  // Keep deliberate empty-day selections and days that still have editable records.
  const previousWorkouts = useRef(workouts);
  useEffect(() => {
    const previous = previousWorkouts.current;
    previousWorkouts.current = workouts;
    if (!selectedDay || previous === workouts || sessions.some(s => s.day === selectedDay)) return;
    const ids = new Set(previous.filter(w => workoutDayKey(w.startedAt) === selectedDay).map(w => w.id));
    const moved = sessions.find(s => ids.has(s.workout.id));
    if (moved) {
      setAnchor(moved.day);
      setSelectedDay(null);
    }
  }, [workouts, sessions, selectedDay]);
  const sessionsByDay = useMemo(() => {
    const counts = new Map<string, number>();
    for (const session of sessions) {
      if (session.completedSets > 0) counts.set(session.day, (counts.get(session.day) ?? 0) + 1);
    }
    return counts;
  }, [sessions]);
  const exerciseOptions = useMemo(() => {
    const byId = new Map(exercises.map(exercise => [exercise.id, exercise]));
    return [...byExercise.keys()].flatMap(id => {
      const exercise = byId.get(id);
      return exercise ? [exercise] : [];
    });
  }, [byExercise, exercises]);
  const selectedExercise = exercises.find(exercise => exercise.id === selectedExerciseId) ?? exerciseOptions[0];
  const todayKey = localDayKey(today);
  const start = period === 'all' ? null : periodStart(focusDate, period);
  const end = start && period !== 'all' ? adjacentPeriod(start, period, 1) : null;
  const startKey = start ? localDayKey(start) : '';
  const endKey = end ? localDayKey(end) : '';
  const days: CalendarDay[] = [];
  if (start && end) {
    for (let date = mondayOf(start); date < end || date.getDay() !== 1; date = plusDays(date, 1)) {
      const key = localDayKey(date);
      days.push({ key, date, count: sessionsByDay.get(key) ?? 0, inPeriod: date >= start && date < end, today: key === todayKey, future: key > todayKey });
    }
  }
  const shown = currentView === 'calendar' ? sessions.filter(session => {
    if (selectedDay) return session.day === selectedDay;
    return !start || (session.day >= startKey && session.day < endKey);
  }) : [];
  const exerciseIndex = useMemo(() => historyExerciseIndex(workoutSets, exercises), [workoutSets, exercises]);
  const hasQuery = !!query.trim();
  const matching = filterHistorySessions(shown, query, exerciseIndex);
  const canGoBack = !!start && sessions.some(session => session.day < startKey);
  const canGoForward = !!start && period !== 'all' && start < periodStart(today, period);
  const dayLabel = selectedDay ? dateLabel(focusDate.toISOString()) : null;
  // Keep empty imports in the editable list, outside the totals and trend.
  const trained = shown.filter(session => session.completedSets > 0);
  const capacityPoints = selectedDay ? [] : trained.slice(0, 6).reverse().map(({ workout, volume }) => ({ workout, value: toDisplayWeight(volume, weightUnit), label: formatVolume(volume, weightUnit) }));

  function changeView(next: ProgressView) {
    if (requestedId) {
      setExerciseId(requestedId);
      router.setParams({ exerciseId: undefined });
    }
    setView(next);
  }

  const header = <View style={styles.header}>
    <Header eyebrow="YOUR PROGRESS" title="训练进度" right={<Button label="计划执行" size="sm" variant="secondary" onPress={() => router.push('/program-progress')} />} />
    <Segmented options={views} value={currentView} onChange={changeView} />
    {!ready ? <View style={styles.loading}><ActivityIndicator color={c.accent} /><Text style={styles.help}>正在加载训练记录</Text></View> : currentView === 'exercise' ? <ExerciseProgressView selected={selectedExercise} options={exerciseOptions} progressByExercise={byExercise} onOpenWorkout={openWorkout} onSelect={id => {
      setView('exercise');
      setExerciseId(id);
      if (requestedId) router.setParams({ exerciseId: undefined });
    }} /> : currentView === 'muscle' ? <WeeklyMuscleReview sessions={sessions} sets={workoutSets} exercises={exercises} today={today} unit={weightUnit} onOpenWorkout={openWorkout} /> : <>
      <WeeklyTrainingGoal weeks={weeks} showRecent />
      <Segmented options={periods} value={period} onChange={next => {
        if (next === period) return;
        setPeriod(next);
        setSelectedDay(null);
      }} />
      {start && period !== 'all' ? <TrainingCalendar label={periodLabel(start, period)} days={days} selectedDay={selectedDay} canGoBack={canGoBack} canGoForward={canGoForward} onMove={direction => {
        setAnchor(localDayKey(adjacentPeriod(start, period, direction)));
        setSelectedDay(null);
      }} onToday={() => {
        setAnchor(undefined);
        setSelectedDay(null);
      }} onSelect={day => {
        setAnchor(day.key);
        setSelectedDay(selectedDay === day.key ? null : day.key);
      }} /> : null}
      <PeriodSummary sessions={trained} title={dayLabel ? `${dayLabel}汇总` : period === 'all' ? '全部训练汇总' : '时段汇总'} />
      {capacityPoints.some(point => point.value > 0) ? <>
        <SectionTitle title="训练容量趋势" />
        <TrainingProgressChart description={`最近 ${capacityPoints.length} 次训练`} points={capacityPoints} unit={`${weightUnit} × 次`} onOpenWorkout={openWorkout} />
      </> : null}
      <View style={styles.listHeading}>
        <SectionTitle title={dayLabel ? `${dayLabel}训练记录` : '训练记录'} />
        {selectedDay ? <Pressable accessibilityRole="button" onPress={() => setSelectedDay(null)} style={styles.reset}><Text style={styles.resetLabel}>清除日期</Text></Pressable> : null}
      </View>
      <Field value={query} onChangeText={setQuery} placeholder="搜索训练名称、笔记或已完成动作" accessibilityLabel="搜索训练记录" />
      {hasQuery ? <View style={styles.listHeading}>
        <Text style={styles.help}>当前日期范围内找到 {matching.length} / {shown.length} 条记录</Text>
        <Pressable accessibilityRole="button" onPress={() => setQuery('')} style={styles.reset}><Text style={styles.resetLabel}>清除搜索</Text></Pressable>
      </View> : <Text style={styles.help}>仅筛选当前日期范围内的记录，汇总与趋势不变。</Text>}
    </>}
  </View>;

  return <Page scroll={false}>
    <FlatList key={currentView === 'exercise' ? `${currentView}-${selectedExercise?.id ?? ''}` : currentView} data={matching} keyExtractor={session => session.workout.id} contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" ListHeaderComponent={header} ListEmptyComponent={ready && currentView === 'calendar' ? hasQuery ? <Empty icon="search-outline" title="没有找到匹配的训练" subtitle="试试其他关键词，或扩大日期范围。" action="清除搜索" onAction={() => setQuery('')} /> : <Empty icon="calendar-outline" title={sessions.length ? dayLabel ? '当天没有训练记录' : '这个时段没有训练记录' : '还没有训练记录'} subtitle={sessions.length ? '选择其他日期或切换到全部记录。' : '保存第一次训练后，就能在这里回顾进度。'} /> : null} renderItem={({ item }) => <WorkoutRow session={item} />} />
  </Page>;
}

function PeriodSummary({ sessions, title }: { sessions: TrainingSession[]; title: string }) {
  const styles = useStyles();
  const { preferences: { weightUnit } } = useLibrary();
  let totalSets = 0;
  let totalVolume = 0;
  let totalTimedSeconds = 0;
  const trainingDays = new Set<string>();
  for (const session of sessions) {
    totalSets += session.completedSets;
    totalVolume += session.volume;
    totalTimedSeconds += session.timedSeconds;
    trainingDays.add(session.day);
  }
  return <Card style={styles.summary}>
    <Text style={styles.summaryTitle} accessibilityRole="header">{title}</Text>
    <View style={styles.metrics}><Metric value={String(sessions.length)} label="训练次数" accent /><Metric value={String(trainingDays.size)} label="训练天数" /></View>
    <View style={styles.divider} />
    <View style={styles.metrics}><Metric value={String(totalSets)} label="完成组数" /><Metric value={formatVolume(totalVolume, weightUnit)} label={`训练容量 · ${weightUnit} × 次`} /></View>
    {totalTimedSeconds > 0 ? <Text style={styles.help}>计时组总时长 · {timedLabel(totalTimedSeconds)}</Text> : null}
  </Card>;
}

function WorkoutRow({ session }: { session: TrainingSession }) {
  const styles = useStyles();
  const { c } = useTheme();
  const { workout, completedSets, exerciseCount } = session;
  return <Pressable accessibilityRole="button" accessibilityHint="查看训练明细" onPress={() => openWorkout(workout.id)} style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
    <Card style={styles.workout}>
      <View style={styles.icon}><Ionicons name="checkmark" size={20} color={c.accent} /></View>
      <View style={styles.rowInfo}>
        <Text style={styles.workoutName}>{workout.name}</Text>
        <Text style={styles.workoutMeta}>{workoutStartLabel(workout.startedAt)} · {durationLabel(workout.startedAt, workout.endedAt)} · {exerciseCount} 个动作 · {completedSets} 组</Text>
      </View>
      <Ionicons name="chevron-forward" size={18} color={c.textMuted} />
    </Card>
  </Pressable>;
}

const useStyles = makeStyles(c => ({
  page: { width: '100%', maxWidth: 720, alignSelf: 'center', paddingHorizontal: space.page, paddingBottom: 42 },
  header: { gap: 16 },
  loading: { minHeight: 180, gap: 12, alignItems: 'center', justifyContent: 'center' },
  help: { color: c.textMuted, fontSize: 13 },
  summary: { gap: 14 },
  summaryTitle: { color: c.text, fontSize: 16, fontWeight: '800' },
  metrics: { flexDirection: 'row', gap: 12 },
  divider: { height: 1, backgroundColor: c.border },
  listHeading: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 4 },
  reset: { minHeight: 44, justifyContent: 'center', paddingLeft: 12 },
  resetLabel: { color: c.accent, fontSize: 13, fontWeight: '700' },
  row: { marginTop: 10 },
  pressed: { opacity: 0.7 },
  workout: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 42, height: 42, borderRadius: 13, backgroundColor: c.accentSoft, justifyContent: 'center', alignItems: 'center' },
  rowInfo: { flex: 1, gap: 5 },
  workoutName: { color: c.text, fontSize: 15, fontWeight: '700' },
  workoutMeta: { color: c.textMuted, fontSize: 12, lineHeight: 17 },
}));
