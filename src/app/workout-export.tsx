import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { Alert } from 'react-native';
import { space } from '@/ui/theme';
import { useHistory, useLibrary } from '@/lib/data';
import { saveTextFile } from '@/lib/save-text-file';
import { localDayKey, plusDays } from '@/lib/training-progress';
import { useTrainingDate } from '@/lib/use-training-date';
import { trainingCsv, workoutExport } from '@/lib/workout-csv';
import { Button, Card, Field, Header, ListRow, Page, SectionTitle, Segmented, Txt } from '@/ui/components';

const groups = [{ value: 'working', label: '仅正式组' }, { value: 'both', label: '含热身组' }] as const;

export default function WorkoutExport() {
  const { workouts, sets } = useHistory();
  const { exercises, ready } = useLibrary();
  const today = useTrainingDate();
  const [start, setStart] = useState(() => localDayKey(plusDays(today, -29)));
  const [end, setEnd] = useState(() => localDayKey(today));
  const [kind, setKind] = useState<'working' | 'both'>('working');
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  // Resuming in another time zone can change both the rows and their local start times.
  const report = workoutExport(workouts, sets, exercises, start, end, kind === 'both');

  async function save() {
    if (running.current || !report.rows.length) return;
    running.current = true;
    setPending(true);
    try {
      await saveTextFile(trainingCsv(report.rows), `练迹-训练明细-${start}-${end}.csv`, 'text/csv', '保存训练明细');
    } catch (error) {
      Alert.alert('无法导出训练明细', error instanceof Error ? error.message : String(error));
    } finally {
      running.current = false;
      setPending(false);
    }
  }
  return <Page>
    <Header title="训练明细 CSV" onBack={() => router.canGoBack() ? router.back() : router.replace('/me')} />
    <Card style={{ gap: space.md }}>
      <SectionTitle title="导出日期" />
      <Field label="开始日期" placeholder="YYYY-MM-DD" value={start} onChangeText={setStart} />
      <Field label="结束日期" placeholder="YYYY-MM-DD" value={end} onChangeText={setEnd} />
      <Segmented accessibilityLabel="导出组别" options={groups} value={kind} onChange={setKind} />
      <Txt variant="caption" tone="muted">每行一个已完成组，含训练名、动作、重量（kg）、次数或秒数及 RPE。笔记、饮食和身体记录均省略。</Txt>
    </Card>
    <Card variant="data" style={{ gap: space.sm }}>
      <SectionTitle title="导出预览" />
      {report.error ? <Txt>{report.error}</Txt> : !ready ? <Txt>正在读取本机记录</Txt> : <>
        <Txt variant="title3">{report.sessions} 场训练 · {report.rows.length} 行明细</Txt>
        {report.rows.length ? <Txt variant="caption" tone="muted">按训练时间排列，预览前 {Math.min(3, report.rows.length)} 行。</Txt>
          : <Txt>这个范围没有符合条件的训练组。</Txt>}
        {report.rows.slice(0, 3).map((row, i) => <ListRow key={i} title={`${row.exercise} · 原组序 ${row.group}`}
          subtitle={`${row.day} · ${row.kind} · ${row.kg} kg · ${row.seconds !== '' ? row.seconds + ' 秒' : row.reps + ' 次'}`} />)}
      </>}
    </Card>
    <Button label="保存 CSV 文件" icon="download-outline" disabled={!ready || !report.rows.length} loading={pending} onPress={save} />
  </Page>;
}
