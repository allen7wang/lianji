import { router, useLocalSearchParams } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { useTheme } from '@/ui/theme';
import { useActions, useLibrary } from '@/lib/data';
import { buildProgramCalendar, gearOptions, matchingPrograms, matchingSessionDays, programGoals, type ProgramGear, type ProgramGoal } from '@/lib/program-calendar';
import { programSports, templatePlanId, type TrainingProgram } from '@/lib/plan-templates';
import { recommendStarter, starterGoals, starterWeekdays, type StarterGoal } from '@/lib/starter-week';
import { localDayKey } from '@/lib/training-progress';
import { scheduleKey, type ScheduledTraining } from '@/lib/training-schedule';
import { useTrainingDate } from '@/lib/use-training-date';
import { Badge, Button, Card, Empty, Field, Header, ListRow, Page, SectionTitle, Txt } from '@/ui/components';
import { SingleSessionPreview } from '@/ui/single-session-preview';

const chips = { flexDirection: 'row', flexWrap: 'wrap', gap: 8 } as const;
const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const back = () => router.canGoBack() ? router.back() : router.replace('/plans');

export default function ProgramBuilder() {
  const { mode } = useLocalSearchParams<{ mode?: string }>();
  const single = mode === 'single';
  const [goal, setGoal] = useState<ProgramGoal>('入门力量');
  const [gear, setGear] = useState<ProgramGear>('徒手');
  const [sport, setSport] = useState('全部项目');
  const [selected, setSelected] = useState<TrainingProgram | null>(null);
  const [maxSets, setMaxSets] = useState(Infinity);
  const [trial, setTrial] = useState<ReturnType<typeof matchingSessionDays>[number] | null>(null);
  const options = matchingPrograms(goal, gear, sport);
  const days = single ? matchingSessionDays(options, maxSets) : [];
  if (mode === 'starter') return <StarterWeek />;
  if (single && trial) return <SingleSessionPreview {...trial} onBack={() => setTrial(null)} />;
  if (selected) return <CalendarEditor program={selected} onBack={() => setSelected(null)} />;
  return <Page>
    <Header title={single ? '挑选单次训练' : '选择适合的模板'} onBack={back} />
    <SectionTitle title="训练目标" />
    <View style={chips}>{programGoals.map(value => <Badge key={value} label={value} active={goal === value} onPress={() => setGoal(value)} />)}</View>
    {goal === '专项力量' && <View style={chips}>{programSports.map(value => <Badge key={value} label={value} active={sport === value} onPress={() => setSport(value)} />)}</View>}
    <SectionTitle title="可用器械" />
    <View style={chips}>{gearOptions.map(value => <Badge key={value} label={value} active={gear === value} onPress={() => setGear(value)} />)}</View>
    {single ? <>
      <SectionTitle title="本次组数上限" />
      <View style={chips}>{[8, 12, Infinity].map(value => <Badge key={value} label={Number.isFinite(value) ? `${value} 组` : '不限'} active={maxSets === value} onPress={() => setMaxSets(value)} />)}</View>
      <SectionTitle title={`可选训练日 · ${days.length}`} caption="按总组数从少到多排列" />
      {days.length ? <Card>
        {days.map(({ program, day, sets }, index) => <ListRow key={templatePlanId(program.id, day.id)} title={`${program.name} · ${day.name}`}
          subtitle={`${sets} 组 · ${day.exercises.length} 个动作 · ${day.focus}`} divider={index < days.length - 1}
          onPress={() => setTrial({ program, day, sets })} />)}
      </Card> : <Empty icon="barbell-outline" title="没有符合条件的训练日" subtitle="可以提高组数上限，或更换目标和可用器械。" />}
    </> : <>
      <SectionTitle title={`匹配的模板 · ${options.length}`} />
      {options.map(program => <Card key={program.id} style={{ gap: 10 }}>
        <Txt variant="title3">{program.name}</Txt>
        <Txt>{program.description}</Txt>
        <Txt variant="caption" tone="muted">{program.level} · {program.equipment.join(' / ')}</Txt>
        <Txt variant="caption" tone="muted">{program.frequency}</Txt>
        <Button label={`编排${program.name}`} variant="secondary" onPress={() => setSelected(program)} />
      </Card>)}
      {!options.length && <Empty icon="barbell-outline" title="当前组合没有匹配模板" subtitle="可以更换训练目标，或选择实际可用的器械。" />}
    </>}
  </Page>;
}

function StarterWeek() {
  const { c } = useTheme();
  const [goal, setGoal] = useState<StarterGoal>('入门');
  const [gear, setGear] = useState<ProgramGear>('徒手');
  const [count, setCount] = useState<1 | 2>(2);
  const [step, setStep] = useState<'start' | 'preview' | 'schedule'>('start');
  const { program, fallback } = recommendStarter(goal, gear);
  const day = program.days[0];
  const reset = () => setStep('start');
  const setCountFor = (item: typeof day) => item.exercises.reduce((sum, move) => sum + move.sets, 0);
  if (step === 'preview') return <SingleSessionPreview program={program} day={day} sets={setCountFor(day)} onBack={reset} />;
  if (step === 'schedule') return <CalendarEditor program={program} starterCount={count} onBack={reset} />;
  return <Page>
    <Header title="首周训练" subtitle="选一个方向，先看看接下来七天怎么练。" onBack={back} />
    <SectionTitle title="训练方向" />
    <View style={{ gap: 8 }}>
      {[0, 3].map(offset => <View key={offset} style={{ flexDirection: 'row', gap: 8 }}>
        {starterGoals.slice(offset, offset + 3).map(item => <Pressable key={item} accessibilityRole="button"
          accessibilityState={{ selected: goal === item }} onPress={() => setGoal(item)}
          style={({ pressed }) => ({ flex: 1, minHeight: 46, borderRadius: 14, padding: 8, alignItems: 'center',
            justifyContent: 'center', backgroundColor: goal === item ? c.inverse : c.surfaceAlt, opacity: pressed ? 0.75 : 1 })}>
          <Txt variant="bodyStrong" tone={goal === item ? 'inverse' : 'default'}>{item}</Txt>
        </Pressable>)}
      </View>)}
    </View>
    <SectionTitle title="可用器械" />
    <View style={chips}>{gearOptions.map(item => <Badge key={item} label={item} active={item === gear} onPress={() => setGear(item)} />)}</View>
    <SectionTitle title="首周安排" />
    <View style={chips}>{([1, 2] as const).map(item => <Badge key={item} label={item + ' 次'} active={item === count} onPress={() => setCount(item)} />)}</View>
    <Card variant="soft" style={{ gap: 10 }}>
      <Txt variant="title2" accessibilityLiveRegion="polite">{program.name}</Txt>
      {fallback && <Txt tone="warning">{goal}专项需要健身房器械，先展示符合当前器械的通用训练。</Txt>}
      <Txt variant="caption" tone="muted">{program.equipment.join(' / ')}</Txt>
      {program.days.slice(0, count).map((item, index) => <View key={item.id} style={{ gap: 3 }}>
        <Txt variant="bodyStrong">第 {1 + index * 3} 天 · {item.name}</Txt>
        <Txt variant="caption">{item.exercises.length} 个动作 · {setCountFor(item)} 组 · {item.focus}</Txt>
      </View>)}
      <Button label="预览并试练第一天" icon="play" onPress={() => setStep('preview')} />
      <Button label="预览首周日历" variant="secondary" icon="calendar-outline" onPress={() => setStep('schedule')} />
      <Txt variant="caption" tone="muted">试练只记录一次。日历可改时间，确认后才保存，已有同名模板沿用你的改动。</Txt>
    </Card>
  </Page>;
}

function CalendarEditor({ program, onBack, starterCount }: { program: TrainingProgram; onBack: () => void; starterCount?: 1 | 2 }) {
  const { ready, plans, planItems, exercises, schedule } = useLibrary();
  const { scheduleProgram } = useActions();
  const today = useTrainingDate();
  const todayKey = localDayKey(today);
  const [startDay, setStartDay] = useState(todayKey);
  const [weeks, setWeeks] = useState(starterCount ? 1 : 4);
  const [days, setDays] = useState(() => starterCount ? starterWeekdays(today.getDay(), starterCount) : program.days.map((_, i) => (today.getDay() + Math.floor(i * 7 / program.days.length)) % 7));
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
