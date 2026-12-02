import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { Platform, Switch, View } from 'react-native';
import { useHistory, useLibrary } from '@/lib/data';
import { saveCardImage } from '@/lib/save-card-image';
import { buildWorkoutCard } from '@/lib/workout-card';
import { Card, Empty, Header, Page, Txt } from '@/ui/components';
import WorkoutCardCanvas from '@/ui/workout-card-canvas';

export default function WorkoutCardScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  return <CardEditor key={id} workoutId={id} />;
}

function CardEditor({ workoutId }: { workoutId?: string }) {
  const { workouts, sets } = useHistory();
  const { ready, exercises, preferences: { weightUnit } } = useLibrary();
  const [showName, setShowName] = useState(false);
  const [showExercises, setShowExercises] = useState(false);
  const workout = workouts.find(w => w.id === workoutId && w.endedAt);
  const card = useMemo(() => workout ? buildWorkoutCard(workout, sets, exercises, weightUnit, { showName, showExercises }) : null,
    [workout, sets, exercises, weightUnit, showName, showExercises]);
  const back = () => router.canGoBack() ? router.back() : router.replace('/history');
  return <Page>
    <Header title="训练卡" onBack={back} />
    {!ready ? <Txt tone="muted">正在读取记录…</Txt> : !card ? <Empty icon="image-outline" title="没有可生成的训练卡" subtitle="请选择至少完成一个工作组的已保存训练。" /> : <>
      <Card style={{ gap: 12 }}>
        <Txt variant="title3">图片内容</Txt>
        <DisplayOption label="显示训练名称" value={showName} onChange={setShowName} />
        <DisplayOption label="显示动作摘要" value={showExercises} onChange={setShowExercises} />
      </Card>
      <WorkoutCardCanvas card={card} web={Platform.OS === 'web'} onSave={async png => saveCardImage(png, card.day)}
        dom={{ matchContents: true, scrollEnabled: false }} />
    </>}
  </Page>;
}

function DisplayOption({ label, value, onChange }: { label: string; value: boolean; onChange: (value: boolean) => void }) {
  return <View style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
    <Txt>{label}</Txt>
    <Switch accessibilityLabel={label} value={value} onValueChange={onChange} />
  </View>;
}
