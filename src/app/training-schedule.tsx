import { Ionicons } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, Modal, Pressable, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useActions, useActiveWorkout, useHistory, useLibrary } from '@/lib/data';
import { localDayKey, mondayOf } from '@/lib/training-progress';
import { completedScheduleKeys, parseScheduleDay, scheduleKey, scheduleStatus, workoutScheduleDay, type ScheduledTraining } from '@/lib/training-schedule';
import type { Plan } from '@/lib/types';
import { useTrainingDate } from '@/lib/use-training-date';
import { Badge, Button, Card, Empty, Field, IconButton, Page, Sheet, Txt } from '@/ui/components';
import { makeStyles, useTheme, space } from '@/ui/theme';

const weekdays = ['一', '二', '三', '四', '五', '六', '日'];

function shiftDay(date: Date, offset: number) {
  const result = new Date(date);
  result.setDate(result.getDate() + offset);
  return result;
}

function dateTitle(date: Date) {
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function weekTitle(start: Date) {
  const end = shiftDay(start, 6);
  return `${dateTitle(start)} – ${start.getFullYear() === end.getFullYear() ? `${end.getMonth() + 1}月${end.getDate()}日` : dateTitle(end)}`;
}

export default function TrainingSchedule() {
  const { day, planId } = useLocalSearchParams<{ day?: string | string[]; planId?: string | string[] }>();
  const requestedDay = Array.isArray(day) ? day[0] : day;
  const preferredPlanId = Array.isArray(planId) ? planId[0] : planId;
  return <ScheduleContent key={JSON.stringify([requestedDay, preferredPlanId])} initialDay={requestedDay} preferredPlanId={preferredPlanId} />;
}

function ScheduleContent({ initialDay, preferredPlanId }: { initialDay?: string; preferredPlanId?: string }) {
  const styles = useStyles();
  const { c } = useTheme();
  const { ready, plans, schedule } = useLibrary();
  const { workouts, sets: workoutSets } = useHistory();
  const { schedulePlan, unschedulePlan, moveSchedule, startWorkout } = useActions();
  const { workout: active } = useActiveWorkout();
  const today = useTrainingDate();
  const [selectedDay, setSelectedDay] = useState(initialDay);
  const [showPicker, setShowPicker] = useState(false);
  const [moving, setMoving] = useState<ScheduledTraining | null>(null);
  const [target, setTarget] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const date = parseScheduleDay(selectedDay) ?? today;
  const { todayKey, completed } = useMemo(() => ({
    todayKey: localDayKey(today), completed: completedScheduleKeys(workouts, workoutSets),
  }), [workouts, workoutSets, today]);
  const dayKey = localDayKey(date);
  const activeDay = active && workoutScheduleDay(active.startedAt);
  const canAssign = dayKey >= todayKey;
  const start = mondayOf(date);
  const entriesByDay = useMemo(() => {
    const grouped = new Map<string, ScheduledTraining[]>();
    for (const entry of schedule) {
      const entries = grouped.get(entry.day);
      if (entries) entries.push(entry);
      else grouped.set(entry.day, [entry]);
    }
    return grouped;
  }, [schedule]);
  const dayEntries = entriesByDay.get(dayKey) ?? [];
  const planById = useMemo(() => new Map(plans.map(plan => [plan.id, plan])), [plans]);
  const assigned = new Set(dayEntries.map(entry => entry.planId));
  const available = plans.filter(plan => !assigned.has(plan.id));
  const preferred = available.find(plan => plan.id === preferredPlanId);
  const atTarget = entriesByDay.get(target) ?? [];
  const targetValid = !!parseScheduleDay(target) && target >= todayKey && target !== moving?.day;
  const duplicate = atTarget.some(e => e.planId === moving?.planId);

  function selectDate(next: Date | null) {
    if (pending.current) return;
    setSelectedDay(next ? localDayKey(next) : undefined);
    setError('');
  }

  function closePicker() {
    if (pending.current) return;
    setShowPicker(false);
    setError('');
  }

  async function updateSchedule(operation: () => Promise<void>, fallback: string) {
    if (pending.current) return false;
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      await operation();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback);
      return false;
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  async function add(plan: Plan) {
    if (dayKey < localDayKey(new Date())) {
      setError('请选择今天或之后的日期。');
      return;
    }
    if (await updateSchedule(() => schedulePlan(dayKey, plan.id), '无法添加安排，请重试。')) setShowPicker(false);
  }

  async function startEntry(entry: ScheduledTraining) {
    if (active?.planId !== entry.planId) return startWorkout(entry.planId);
    if (activeDay !== entry.day) {
      throw new Error(`「${active.name}」于 ${activeDay} 开始，完成后计入开始日。请先结束这次训练，再开始今天的安排。`);
    }
    return active.id;
  }

  function confirmRemoval(entry: ScheduledTraining, name: string) {
    Alert.alert('移除训练安排？', `移除${dateTitle(date)}的「${name}」安排。`, [
      { text: '取消', style: 'cancel' },
      { text: '移除', style: 'destructive', onPress: () => { void updateSchedule(() => unschedulePlan(entry.day, entry.planId), '无法移除安排，请重试。'); } },
    ]);
  }

  return <Page>
    <View style={styles.content}>
      <View style={styles.toolbar}>
        <IconButton icon="chevron-back" label="返回" onPress={() => router.canGoBack() ? router.back() : router.replace('/')} />
        <Text accessibilityRole="header" style={styles.title}>训练安排</Text>
        <Pressable accessibilityRole="button" accessibilityState={{ disabled: saving }} disabled={saving} onPress={() => selectDate(null)} style={styles.todayButton}>
          <Text style={styles.todayText}>回到今天</Text>
        </Pressable>
      </View>
      <Card style={styles.calendar}>
        <View style={styles.weekHeading}>
          <Pressable accessibilityRole="button" accessibilityLabel="上一周" accessibilityState={{ disabled: saving }} disabled={saving} onPress={() => selectDate(shiftDay(date, -7))} style={styles.weekArrow}><Ionicons name="chevron-back" color={c.text} size={20} /></Pressable>
          <Text accessibilityLiveRegion="polite" style={styles.weekLabel}>{weekTitle(start)}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="下一周" accessibilityState={{ disabled: saving }} disabled={saving} onPress={() => selectDate(shiftDay(date, 7))} style={styles.weekArrow}><Ionicons name="chevron-forward" color={c.text} size={20} /></Pressable>
        </View>
        <View style={styles.days}>
          {weekdays.map((weekday, index) => {
            const day = shiftDay(start, index);
            const key = localDayKey(day);
            const count = entriesByDay.get(key)?.length ?? 0;
            const isToday = key === todayKey;
            const selected = key === dayKey;
            return <Pressable key={key} accessibilityRole="button" accessibilityLabel={`${dateTitle(day)}，周${weekday}，${isToday ? '今天，' : ''}${count ? `${count} 项安排` : '无安排'}`} accessibilityState={{ selected, disabled: saving }} disabled={saving} onPress={() => selectDate(day)} style={({ pressed }) => [styles.day, isToday && styles.dayToday, selected && styles.daySelected, pressed && styles.pressed]}>
              <Text style={[styles.dayLabel, selected && styles.dayTextSelected]}>周{weekday}</Text>
              <Text style={[styles.dayNumber, selected && styles.dayTextSelected]}>{day.getDate()}</Text>
              <View style={[styles.dot, count > 0 && styles.dotVisible, count > 0 && selected && styles.dotSelected]} />
            </Pressable>;
          })}
        </View>
        <View style={styles.legend}><View style={[styles.dot, styles.dotVisible]} /><Text style={styles.muted}>有训练安排</Text></View>
      </Card>
      {!ready ? <View style={styles.loading}><ActivityIndicator color={c.accent} /><Text style={styles.muted}>正在加载训练安排</Text></View> : <>
        <View style={styles.dateHeading}>
          <Text accessibilityRole="header" accessibilityLiveRegion="polite" style={styles.dateTitle}>{dateTitle(date)}{dayKey === todayKey ? ' · 今天' : ''}</Text>
          <Text style={styles.muted}>{dayEntries.length} 项安排</Text>
        </View>
        {dayEntries.length === 0 ? <Card><Text style={styles.muted}>这一天没有安排训练。</Text></Card> : dayEntries.map(entry => {
          const status = scheduleStatus(entry, todayKey, completed);
          const name = planById.get(entry.planId)?.name ?? '未知计划';
          const started = active?.planId === entry.planId && activeDay === entry.day;
          const resume = status === '待训练' && started ? active : null;
          return <Card key={scheduleKey(entry)} style={styles.entry}>
            <View style={styles.entryIcon}><Ionicons name={status === '已完成' ? 'checkmark-circle-outline' : 'calendar-outline'} color={c.accent} size={22} /></View>
            <View style={styles.entryContent}>
              <Text style={styles.planName}>{name}</Text>
              <Text style={[styles.status, status === '已完成' && styles.done, status === '待训练' && styles.due]}>{resume ? `继续「${resume.name}」` : status}</Text>
            </View>
            {status === '待训练' ? <IconButton icon="play" label={resume ? `继续${resume.name}` : `开始${name}`} disabled={saving} onPress={() => {
              void startEntry(entry).then(() => router.push('/workout')).catch(cause => {
                Alert.alert('无法开始训练', cause instanceof Error ? cause.message : '请再试一次。', [
                  { text: '取消', style: 'cancel' },
                  { text: '查看进行中的训练', onPress: () => router.push('/workout') },
                ]);
              });
            }} /> : null}
            {status !== '已完成' && !started && <Button label="改期" size="sm" variant="secondary" accessibilityLabel={`改期${name}`} disabled={saving} onPress={() => {
              setError(''); setMoving(entry); setTarget(dayKey < todayKey ? todayKey : localDayKey(shiftDay(date, 1)));
            }} />}
            <Pressable accessibilityRole="button" accessibilityLabel={`移除${name}的安排`} accessibilityState={{ disabled: saving }} disabled={saving} onPress={() => confirmRemoval(entry, name)} style={({ pressed }) => [styles.remove, pressed && styles.pressed]}><Ionicons name="trash-outline" color={c.danger} size={20} /></Pressable>
          </Card>;
        })}
        {!showPicker && !moving && error ? <Text accessibilityRole="alert" accessibilityLiveRegion="assertive" style={styles.error}>{error}</Text> : null}
        {!canAssign ? <Text style={styles.muted}>可以为今天或之后的日期添加安排。</Text> : null}
        {canAssign && !plans.length ? <Button label="前往训练计划" icon="arrow-forward" variant="secondary" onPress={() => router.navigate('/plans')} /> : null}
        {canAssign && preferred ? <Button label={saving ? '正在处理…' : `安排「${preferred.name}」`} icon="add" disabled={saving} onPress={() => { void add(preferred); }} /> : null}
        {canAssign && available.length > (preferred ? 1 : 0) ? <Button label={preferred ? '选择其他计划' : '安排训练计划'} icon="calendar-outline" variant={preferred ? 'secondary' : 'primary'} disabled={saving} onPress={() => { setError(''); setShowPicker(true); }} /> : null}
        {canAssign && plans.length > 0 && !available.length ? <Text style={styles.muted}>所有计划都已安排在这一天。</Text> : null}
      </>}
      {showPicker ? <SchedulePlanPicker date={date} plans={preferred ? available.filter(plan => plan.id !== preferred.id) : available} canAssign={canAssign} saving={saving} error={error} onClose={closePicker} onSelect={plan => { void add(plan); }} /> : null}
      {moving && <Sheet visible title="单次训练改期" subtitle={`${moving.day} · ${planById.get(moving.planId)?.name}`} closeDisabled={saving} onClose={() => { setMoving(null); setError(''); }}>
        <Field label="改到日期" value={target} placeholder="YYYY-MM-DD" maxLength={10} onChangeText={value => { setTarget(value); setError(''); }} />
        <View style={{ flexDirection: 'row', gap: 8 }}>
          {[0, 1, 7].map((offset, i) => <Badge key={offset} label={['今天', '明天', '一周后'][i]} onPress={() => { setTarget(localDayKey(shiftDay(today, offset))); setError(''); }} />)}
        </View>
        <Txt tone="muted">{!targetValid ? '请选择今天或之后、且与原安排不同的日期。' : duplicate ? '目标日期已有同一计划，请选择其他日期。' :
          atTarget.length ? `当天另有：${atTarget.map(e => planById.get(e.planId)?.name).join('、')}` : '目标日期没有其他安排。'}</Txt>
        {!!error && <Txt tone="danger" accessibilityRole="alert">{error}</Txt>}
        <Button label="确认改期" loading={saving} disabled={!targetValid || duplicate} onPress={async () => {
          if (await updateSchedule(() => moveSchedule(moving, target), '改期失败，请重试。')) {
            setMoving(null); setSelectedDay(target);
          }
        }} />
      </Sheet>}
    </View>
  </Page>;
}

function SchedulePlanPicker({ date, plans, canAssign, saving, error, onClose, onSelect }: {
  date: Date;
  plans: Plan[];
  canAssign: boolean;
  saving: boolean;
  error: string;
  onClose: () => void;
  onSelect: (plan: Plan) => void;
}) {
  const styles = useStyles();
  const { c } = useTheme();
  const [query, setQuery] = useState('');
  const filtered = plans.filter(plan => plan.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
    <SafeAreaView style={styles.modal} edges={['top', 'bottom']}>
      <View style={styles.modalHeading}>
        <View style={styles.entryContent}>
          <Text style={styles.modalTitle} accessibilityRole="header">安排训练计划</Text>
          <Text style={styles.muted}>{dateTitle(date)}</Text>
        </View>
        {!saving ? <IconButton icon="close" label="关闭计划选择" onPress={onClose} /> : <ActivityIndicator accessibilityLabel="正在保存安排" color={c.accent} />}
      </View>
      <View style={styles.search}>
        <Field value={query} onChangeText={setQuery} placeholder="搜索计划名称" />
        {error || !canAssign ? <Text accessibilityRole="alert" accessibilityLiveRegion="assertive" style={styles.error}>{error || '请选择今天或之后的日期。'}</Text> : null}
      </View>
      <FlatList data={filtered} keyExtractor={plan => plan.id} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.pickerList} ListEmptyComponent={<Empty icon="search-outline" title="没有找到可安排的计划" subtitle="试试其他关键词。" />} renderItem={({ item }) => <Pressable accessibilityRole="button" accessibilityLabel={`安排${item.name}`} accessibilityState={{ disabled: saving || !canAssign }} disabled={saving || !canAssign} onPress={() => onSelect(item)} style={({ pressed }) => [styles.pickerRow, pressed && styles.pressed]}>
        <Text style={[styles.planName, styles.entryContent]}>{item.name}</Text>
        <Ionicons name="add-circle-outline" color={c.accent} size={23} />
      </Pressable>} />
    </SafeAreaView>
  </Modal>;
}

const useStyles = makeStyles(c => ({
  content: { width: '100%', maxWidth: 720, alignSelf: 'center', gap: 15, paddingTop: 10 },
  toolbar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  title: { color: c.text, fontSize: 22, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  todayButton: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
  todayText: { color: c.accent, fontSize: 13, fontWeight: '800' },
  calendar: { gap: 11, paddingHorizontal: 8, paddingVertical: 10 },
  weekHeading: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 3 },
  weekArrow: { width: 44, height: 44, borderRadius: 12, backgroundColor: c.surfaceAlt, alignItems: 'center', justifyContent: 'center' },
  weekLabel: { flex: 1, textAlign: 'center', color: c.text, fontSize: 14, fontWeight: '700' },
  days: { flexDirection: 'row', gap: 2 },
  day: { flex: 1, minWidth: 0, minHeight: 63, borderRadius: 12, borderWidth: 1, borderColor: 'transparent', alignItems: 'center', justifyContent: 'center', gap: 4, paddingVertical: 5 },
  dayToday: { borderColor: c.accent },
  daySelected: { backgroundColor: c.accent, borderColor: c.accent },
  dayLabel: { color: c.textMuted, fontSize: 11, textAlign: 'center' },
  dayNumber: { color: c.text, fontSize: 16, fontWeight: '800', textAlign: 'center', fontVariant: ['tabular-nums'] },
  dayTextSelected: { color: c.onAccent },
  dot: { width: 5, height: 5, borderRadius: 3 },
  dotVisible: { backgroundColor: c.accent },
  dotSelected: { backgroundColor: c.bg },
  legend: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4 },
  pressed: { opacity: 0.72 },
  dateHeading: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 6 },
  dateTitle: { color: c.text, fontSize: 18, fontWeight: '800' },
  muted: { color: c.textMuted, fontSize: 13, lineHeight: 19 },
  loading: { minHeight: 92, gap: 8, alignItems: 'center', justifyContent: 'center' },
  entry: { flexDirection: 'row', alignItems: 'center', padding: 12, gap: 11 },
  entryIcon: { width: 42, height: 42, borderRadius: 13, backgroundColor: c.accentSoft, alignItems: 'center', justifyContent: 'center' },
  entryContent: { flex: 1, gap: 4 },
  planName: { color: c.text, fontSize: 16, fontWeight: '800' },
  status: { color: c.textMuted, fontSize: 13, fontWeight: '700' },
  done: { color: c.success },
  due: { color: c.warning },
  remove: { width: 44, height: 44, borderRadius: 12, backgroundColor: c.surfaceAlt, alignItems: 'center', justifyContent: 'center' },
  error: { color: c.danger, fontSize: 13, fontWeight: '700' },
  modal: { flex: 1, backgroundColor: c.bg },
  modalHeading: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: space.page },
  modalTitle: { color: c.text, fontSize: 22, fontWeight: '800' },
  search: { gap: 8, paddingHorizontal: space.page, paddingBottom: 10 },
  pickerList: { paddingHorizontal: space.page, paddingBottom: 20 },
  pickerRow: { minHeight: 57, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: 1, borderBottomColor: c.border },
}));
