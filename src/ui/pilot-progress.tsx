import { useRef, useState } from 'react';
import { Platform, Switch, View } from 'react-native';
import { pilotProgress } from '@/lib/pilot-progress';
import { saveTextFile } from '@/lib/save-text-file';
import type { trainingReview } from '@/lib/training-review';
import { Button, Card, Field, Txt } from './components';

const answer = (value: boolean | null) => value === null ? '观察中' : value ? '有' : '无';

export function PilotProgress({ first, today }: { first: ReturnType<typeof trainingReview>; today: Date }) {
  const [open, setOpen] = useState(false);
  const [joined, setJoined] = useState('');
  const [imported, setImported] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  if (!open) return <Button label="自愿反馈复练情况" variant="plain" onPress={() => setOpen(true)} />;
  const result = pilotProgress(first, joined, today, imported);

  async function share() {
    if (!result || saving.current) return;
    saving.current = true;
    setBusy(true);
    try {
      await saveTextFile(JSON.stringify(result, null, 2), 'trail-pilot.json', 'application/json', '分享复练情况', { temporary: true });
      setMessage(Platform.OS === 'web' ? '已请求下载。按需自行分享一次即可。' : '已关闭分享面板。');
    } catch {
      setMessage('导出未完成，请重试。');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  return <Card style={{ gap: 12 }}>
    <Txt variant="bodyStrong">试点复练反馈</Txt>
    <Txt variant="caption" tone="muted">自愿参加，无需回答价格问卷。只导出下方预览的结论，不含身份、日期、次数或训练明细，不自动上传。</Txt>
    <Field label="参加试点的日期" placeholder="YYYY-MM-DD" maxLength={10} value={joined}
      onChangeText={value => { setJoined(value); setMessage(''); }} />
    {!!joined && !result && <Txt tone="danger">请输入有效日期，不能晚于今天。</Txt>}
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <Txt style={{ flex: 1 }}>曾导入或补记旧训练</Txt>
      <Switch accessibilityLabel="曾导入或补记旧训练" value={imported} onValueChange={v => { setImported(v); setMessage(''); }} />
    </View>
    {result && <>
      <Txt variant="bodyStrong">文件预览</Txt>
      {result.cohort === 'history' ? <Txt>含旧记录，单独计数，不纳入新学员复练率。</Txt>
        : result.cohort === 'notStarted' ? <Txt>尚无有效首练，单独计数。</Txt>
        : <>
          <Txt>新学员 · 首周第二次训练　{answer(result.secondSession)}</Txt>
          <Txt>首周另一天也训练　{answer(result.secondDay)}</Txt>
          <Txt>第 22–28 天复练　{answer(result.week4Return)}</Txt>
          <Txt variant="caption" tone="muted">首练当日算第 1 天。同日两场算两次，另一天训练单列。第 8 天和第 29 天起分别统计，观察中不算未复练。</Txt>
        </>}
    </>}
    <Button label={Platform.OS === 'web' ? '下载复练反馈' : '分享复练反馈'} disabled={!result || busy} onPress={share} />
    <Button label="清空并关闭" disabled={busy} variant="plain" onPress={() => { setJoined(''); setImported(false); setMessage(''); setOpen(false); }} />
    {!!message && <Txt accessibilityLiveRegion="polite" tone="muted">{message}</Txt>}
  </Card>;
}
