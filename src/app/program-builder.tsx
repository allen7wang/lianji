import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { View } from 'react-native';
import { useActions, useLibrary } from '@/lib/data';
import { buildProgramCalendar, gearOptions, matchingPrograms, programGoals, type ProgramGear, type ProgramGoal } from '@/lib/program-calendar';
import { programSports, templatePlanId, type TrainingProgram } from '@/lib/plan-templates';
import { localDayKey } from '@/lib/training-progress';
import { scheduleKey, type ScheduledTraining } from '@/lib/training-schedule';
import { useTrainingDate } from '@/lib/use-training-date';
import { Badge, Button, Card, Empty, Field, Header, Page, SectionTitle, Txt } from '@/ui/components';

const chips = { flexDirection: 'row', flexWrap: 'wrap', gap: 8 } as const;
const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const back = () => router.canGoBack() ? router.back() : router.replace('/plans');

export default function ProgramBuilder() {
  const [goal, setGoal] = useState<ProgramGoal>('入门力量');
  const [gear, setGear] = useState<ProgramGear>('徒手');
  const [sport, setSport] = useState('全部项目');
  const [selected, setSelected] = useState<TrainingProgram | null>(null);
  const options = matchingPrograms(goal, gear, sport);
  if (selected) return <CalendarEditor program={selected} onBack={() => setSelected(null)} />;
  return <Page>
    <Header title="选择适合的模板" onBack={back} />
    <SectionTitle title="训练目标" />
    <View style={chips}>{programGoals.map(value => <Badge key={value} label={value} active={goal === value} onPress={() => setGoal(value)} />)}</View>
    {goal === '专项力量' && <View style={chips}>{programSports.map(value => <Badge key={value} label={value} active={sport === value} onPress={() => setSport(value)} />)}</View>}
    <SectionTitle title="可用器械" />
    <View style={chips}>{gearOptions.map(value => <Badge key={value} label={value} active={gear === value} onPress={() => setGear(value)} />)}</View>
    <SectionTitle title={`匹配的模板 · ${options.length}`} />
    {options.map(program => <Card key={program.id} style={{ gap: 10 }}>
      <Txt variant="title3">{program.name}</Txt>
      <Txt>{program.description}</Txt>
      <Txt variant="caption" tone="muted">{program.level} · {program.equipment.join(' / ')}</Txt>
      <Txt variant="caption" tone="muted">{program.frequency}</Txt>
      <Button label={`编排${program.name}`} variant="secondary" onPress={() => setSelected(program)} />
    </Card>)}
    {!options.length && <Empty icon="barbell-outline" title="当前组合没有匹配模板" subtitle="可以更换训练目标，或选择实际可用的器械。" />}
  </Page>;
}

function CalendarEditor({ program, onBack }: { program: TrainingProgram; onBack: () => void }) {
  const { ready, plans, planItems, exercises, schedule } = useLibrary();
  const { scheduleProgram } = useActions();
  const today = useTrainingDate();
  const todayKey = localDayKey(today);
  const [startDay, setStartDay] = useState(todayKey);
  const [weeks, setWeeks] = useState(4);
  const [days, setDays] = useState(() => program.days.map((_, i) => (today.getDay() + Math.floor(i * 7 / program.days.length)) % 7));
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<{ added: number; total: number; firstDay: string } | null>(null);
  const pattern = { startDay, weeks, weekdays: days };
  let entries: ScheduledTraining[] = [];
  let validation = '';
  try {
    entries = buildProgramCalendar(program, pattern, todayKey);
  } catch (cause) {
    validation = cause instanceof Error ? cause.message : '请检查排期。';
  }
  const existing = new Set(schedule.map(scheduleKey));
  const occupied = new Map<string, string[]>();
  for (const entry of schedule) {
    const ids = occupied.get(entry.day);
    if (ids) ids.push(entry.planId);
    else occupied.set(entry.day, [entry.planId]);
  }
  const names = new Map(plans.map(plan => [plan.id, plan.name]));
  for (const day of program.days) {
    const id = templatePlanId(program.id, day.id);
    if (!names.has(id)) names.set(id, day.name);
  }
  const duplicates = entries.filter(entry => existing.has(scheduleKey(entry))).length;
  const conflicts = entries.filter(entry => occupied.get(entry.day)?.some(id => id !== entry.planId)).length;

  async function save() {
    if (inFlight.current || !entries.length) return;
    inFlight.current = true;
    setSaving(true);
    setError('');
    try {
      const added = await scheduleProgram(program.id, pattern);
      setReceipt({ added, total: entries.length, firstDay: entries[0].day });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。');
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  if (receipt) return <Page>
    <Header title="已排入训练日历" onBack={back} />
    <Card variant="soft" style={{ gap: 12 }}>
      <Txt variant="title2">{program.name}</Txt>
      <Txt>共 {receipt.total} 次 · 新增 {receipt.added} 次 · 已有 {receipt.total - receipt.added} 次</Txt>
      <Txt tone="muted">首个训练日 {receipt.firstDay}。当天可从「今天」开始，保存后计入计划执行进度。</Txt>
    </Card>
    <Button label="查看首日安排" icon="calendar-outline" onPress={() => router.replace({ pathname: '/training-schedule', params: { day: receipt.firstDay } })} />
    <Button label="查看计划执行" variant="secondary" onPress={() => router.replace('/program-progress')} />
  </Page>;

  return <Page>
    <Header title="编排训练日历" onBack={saving ? undefined : onBack} />
    <Card style={{ gap: 10 }}>
      <Txt variant="title2">{program.name}</Txt>
      <Txt variant="caption" tone="muted">{program.frequency}</Txt>
      {program.days.map(day => {
        const id = templatePlanId(program.id, day.id);
        const imported = plans.some(plan => plan.id === id);
        const moves = imported ? planItems.filter(item => item.planId === id).map(item => exercises.find(ex => ex.id === item.exerciseId)?.name ?? '自定义动作') : day.exercises.map(item => item.name);
        return <View key={day.id} style={{ gap: 4 }}>
          <Txt variant="bodyStrong">{names.get(id)}</Txt>
          <Txt variant="caption" tone="muted">{moves.join(' · ')}</Txt>
        </View>;
      })}
    </Card>
    <View pointerEvents={saving ? 'none' : 'auto'} style={{ gap: 14 }}>
      <Field label="开始日期" value={startDay} onChangeText={setStartDay} placeholder="YYYY-MM-DD" maxLength={10} />
      <SectionTitle title="连续安排几周" />
      <View style={chips}>{[1, 2, 4, 8].map(value => <Badge key={value} label={`${value} 周`} active={value === weeks} onPress={() => setWeeks(value)} />)}</View>
      <SectionTitle title="每周训练日" caption="从开始日期起，按所选星期依次轮换模板中的训练日。" />
      <View style={chips}>{[1, 2, 3, 4, 5, 6, 0].map(value => <Badge key={value} label={weekdays[value]} active={days.includes(value)} onPress={() => setDays(prev => prev.includes(value) ? prev.filter(d => d !== value) : [...prev, value])} />)}</View>
    </View>
    {validation ? <Txt accessibilityRole="alert" tone="danger">{validation}</Txt> : <Card style={{ gap: 12 }}>
      <Txt variant="title3">排期预览 · {entries.length} 次</Txt>
      <Txt variant="caption" tone="muted">{entries[0].day} 至 {entries[entries.length - 1].day} · 已有 {duplicates} 次</Txt>
      {conflicts > 0 && <Txt tone="warning">{conflicts} 天已有其他训练，保存后将并列安排。</Txt>}
      {(expanded ? entries : entries.slice(0, 4)).map(entry => <View key={scheduleKey(entry)} style={{ gap: 2 }}>
        <Txt variant="caption" tone="muted">{entry.day}{existing.has(scheduleKey(entry)) ? ' · 已安排' : ''}</Txt>
        <Txt>{names.get(entry.planId)}</Txt>
      </View>)}
      {entries.length > 4 && <Button size="sm" variant="plain" label={expanded ? '收起日期' : '查看全部日期'} onPress={() => setExpanded(value => !value)} />}
    </Card>}
    {error && <Txt accessibilityRole="alert" tone="danger">{error}</Txt>}
    <Button label={saving ? '正在保存…' : '确认排入日历'} icon="calendar-outline" disabled={!ready || saving || !entries.length} onPress={save} />
  </Page>;
}
