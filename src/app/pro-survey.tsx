import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { Platform, Switch, View } from 'react-native';
import { useTrailPro } from '@/lib/commerce';
import { useHistory, useLibrary } from '@/lib/data';
import { saveTextFile } from '@/lib/save-text-file';
import { offerPrice, surveyBenefits, surveyChoices, surveyResponse, trainingReview } from '@/lib/training-review';
import { useTrainingDate } from '@/lib/use-training-date';
import { Badge, Button, Card, Header, Page, SectionTitle, Txt } from '@/ui/components';

// Fixed illustration, never built from the user's history.
function SampleCard() {
  const rows = [2, 3, 2, 4];
  return <View accessible accessibilityRole="image" accessibilityLabel="四周对照示例，四周共训练 11 天，比前四周多 3 天。"
    style={{ borderRadius: 22, padding: 20, gap: 14, backgroundColor: '#1B1B1C', borderWidth: 1, borderColor: '#343437' }}>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}>
      <Txt variant="overline" style={{ color: '#FF906B' }}>TRAIL  /  28 DAYS</Txt>
      <Txt variant="caption" style={{ color: '#DEDBD6' }}>四周对照示例</Txt>
    </View>
    <View style={{ flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: 10 }}>
      <Txt variant="title1" style={{ color: '#FFFFFF' }}>训练 11 天</Txt>
      <Txt variant="bodyStrong" style={{ color: '#FF906B' }}>较前四周 +3 天</Txt>
    </View>
    <View style={{ gap: 8 }}>
      {rows.map((days, index) => <View key={index} style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
        <Txt variant="caption" style={{ color: '#DEDBD6', minWidth: 28 }}>W{index+1}</Txt>
        {Array.from({ length: 7 }, (_, n) => <View key={n} style={{ flex: 1, height: 12, borderRadius: 4,
          backgroundColor: n < days ? '#FF733D' : '#404041' }} />)}
        <Txt variant="caption" style={{ color: '#FFFFFF', minWidth: 36, textAlign: 'right' }}>{days} 天</Txt>
      </View>)}
    </View>
  </View>;
}

export default function TrailPro() {
  const { offer } = useLocalSearchParams<{ offer?: string }>();
  const { status, price, error, canRestore, purchase, retry, restore } = useTrailPro();
  const preview = status === 'preview';
  const busy = status === 'loading' || status === 'busy';
  const shown = offerPrice(offer);
  return <Page>
    <Header title="练迹 Pro" eyebrow="四周回顾" onBack={() => router.canGoBack() ? router.back() : router.replace('/me')} />
    <SampleCard />
    <Card style={{ gap: 10 }}>
      <Txt variant="title3">{preview ? '拟议买断价 ¥' + shown + ' · 体验期间不收费' : status === 'owned' ? 'Pro 已解锁' : '一次购买'}</Txt>
      <Txt>保存四周成果卡，查看每周至少两练的周数。首练满 56 天后可对照两个周期。</Txt>
      <Txt variant="caption" tone="muted">训练记录、模板、历史、备份与基础四周日历始终免费。</Txt>
      {preview && <Txt variant="caption" tone="muted">商店未启用。可直接体验，反馈自愿。</Txt>}
      {!preview && status !== 'owned' && <Txt variant="caption" tone="muted">买断不自动续费。使用购买时的商店账号恢复，跨平台权益不互通。</Txt>}
      {busy && <Txt accessibilityLiveRegion="polite">{status === 'busy' ? '正在核对商店交易…' : '正在连接商店…'}</Txt>}
      {!!error && <Txt tone="danger" accessibilityRole="alert">{error}</Txt>}
      {status === 'available' && !!price && <Button label={'买断 Pro · ' + price} onPress={() => void purchase()} />}
      {status === 'error' && <Button label="重新连接商店" onPress={() => void retry()} />}
      {canRestore && status !== 'owned' && <Button label="恢复购买" disabled={busy} variant="secondary" onPress={() => void restore()} />}
      <Button label="查看四周回顾" icon="calendar-outline" variant={preview || status === 'owned' ? 'primary' : 'plain'}
        onPress={() => router.navigate('/training-review')} />
    </Card>
    {preview && <Survey key={shown} price={shown} />}
  </Page>;
}

function Survey({ price }: { price: number }) {
  const { ready } = useLibrary();
  const { workouts, sets } = useHistory();
  const today = useTrainingDate();
  const first = useMemo(() => trainingReview(workouts, sets, today, 'first'), [workouts, sets, today]);
  const [choice, setChoice] = useState<typeof surveyChoices[number]>();
  const [benefit, setBenefit] = useState<typeof surveyBenefits[number]>();
  const [include, setInclude] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const inFlight = useRef(false);
  const response = choice && benefit ? surveyResponse(price, choice, benefit, include ? first : null) : null;

  async function save() {
    if (!response || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setMessage('');
    try {
      await saveTextFile(JSON.stringify(response, null, 2), 'trail-pro-feedback.json', 'application/json', '分享练迹试用反馈', { temporary: true });
      setMessage(Platform.OS === 'web' ? '已请求下载。可自行将文件发给内测组织者。' : '分享面板已关闭。练迹不会自动提交反馈。');
    } catch {
      setMessage('导出未完成，请检查分享权限后重试。');
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  const chips = { flexDirection: 'row', flexWrap: 'wrap', gap: 8 } as const;
  return <>
    <SectionTitle title="体验反馈" caption="答案仅在本页暂存，返回时可继续填写。可预览后自行分享，不会自动上传。" />
    <Card style={{ gap: 14 }}>
      <Txt variant="bodyStrong">你愿意花 ¥{price} 买断吗？</Txt>
      <View style={chips}>{surveyChoices.map(item => <Badge key={item} label={item} active={choice === item} onPress={() => { setChoice(item); setMessage(''); }} />)}</View>
      <Txt variant="bodyStrong">最吸引你的功能</Txt>
      <View style={chips}>{surveyBenefits.map(item => <Badge key={item} label={item} active={benefit === item} onPress={() => { setBenefit(item); setMessage(''); }} />)}</View>
      {ready && first && <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Txt style={{ flex: 1 }}>附首四周训练天数和第四周回访情况</Txt>
        <Switch accessibilityLabel="附四周摘要" value={include} onValueChange={value => { setInclude(value); setMessage(''); }} />
      </View>}
      {response && <View style={{ gap: 6 }}>
        <Txt variant="bodyStrong">文件预览</Txt>
        <Txt>¥{response.offerCNY} · {response.choice} · {response.benefit}</Txt>
        {response.firstFourWeeks && <Txt>训练天数 {response.firstFourWeeks.activeDays.map(days => days ?? '–').join(' / ')} · 第四周{response.firstFourWeeks.week4Return === null ? '尚未结束' : response.firstFourWeeks.week4Return ? '有训练' : '无训练'}</Txt>}
      </View>}
      <Txt variant="caption" tone="muted">不含身份信息、具体日期、身体和饮食数据。清空本页无法撤回已分享的文件。</Txt>
      <Button label={Platform.OS === 'web' ? '下载反馈文件' : '保存或分享反馈'} disabled={!response || pending} loading={pending} onPress={save} />
      <Button label="清空本页答案" disabled={pending} variant="plain" onPress={() => { setChoice(undefined); setBenefit(undefined); setInclude(false); setMessage(''); }} />
      {!!message && <Txt accessibilityLiveRegion="polite" tone="muted">{message}</Txt>}
    </Card>
  </>;
}
