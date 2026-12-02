import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { View } from 'react-native';
import { useActions, useActiveWorkout, useLibrary } from '@/lib/data';
import type { ProgramDay, TrainingProgram } from '@/lib/plan-templates';
import { defaultUnit } from '@/lib/training-target';
import { targetLabel } from '@/lib/types';
import { Button, Card, Header, Page, SectionTitle, Txt } from './components';

export function SingleSessionPreview({ program, day, sets, onBack }: {
  program: TrainingProgram; day: ProgramDay; sets: number; onBack: () => void;
}) {
  const { ready } = useLibrary();
  const { workout: active } = useActiveWorkout();
  const { startSingleSession } = useActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  async function start() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await startSingleSession(program.id, day.id);
      router.replace('/workout');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法开始试练，请重试。');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return <Page>
    <Header title={day.name} eyebrow={program.name} onBack={busy ? undefined : onBack} />
    <Card variant="soft" style={{ gap: 8 }}>
      <Txt variant="title2">{day.exercises.length} 个动作 · {sets} 组</Txt>
      <Txt>{day.focus}</Txt>
      <Txt variant="caption" tone="muted">{program.equipment.join(' / ')}</Txt>
    </Card>
    <SectionTitle title="本次动作" />
    <Card style={{ gap: 16 }}>{day.exercises.map(item => <View key={item.name} style={{ gap: 3 }}>
      <Txt variant="bodyStrong">{item.name}</Txt>
      <Txt tone="muted">{item.sets} 组 × {targetLabel(item.reps, item.unit ?? defaultUnit({ name: item.name, isCustom: 0 }))} · 组间休息 {item.restSeconds ?? 90} 秒</Txt>
    </View>)}</Card>
    {error && <Txt tone="danger" accessibilityRole="alert">{error}</Txt>}
    {active && !busy ? <>
      <Txt>「{active.name}」正在进行中。</Txt>
      <Button label="继续当前训练" icon="play" onPress={() => router.replace('/workout')} />
    </> : <>
      <Txt tone="muted">仅记录这一次。完成后可在训练详情存为计划。</Txt>
      <Button label="开始这次试练" icon="play" loading={busy} disabled={!ready || busy} onPress={start} />
    </>}
  </Page>;
}
