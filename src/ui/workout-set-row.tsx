import { Ionicons } from '@expo/vector-icons';
import { memo, useLayoutEffect, useRef, useState } from 'react';
import { Keyboard, Pressable, Text, TextInput, View } from 'react-native';
import { isWarmup, targetLabel, type WeightUnit, type WorkoutSet } from '@/lib/types';
import { formatWeight, formatWeightValue, parseWeightInput } from '@/lib/units';
import { Txt } from './components';
import { makeStyles, radius, space, type, useTheme } from './theme';

export type SetInputPatch = Partial<Pick<WorkoutSet, 'weight' | 'reps'>>;
type Field = keyof SetInputPatch;
type Draft = {
  text: string;
  mustSave?: boolean;
  pending?: { value: number; saved: Promise<void> };
  error?: string;
};
type Drafts = Partial<Record<Field, Draft>>;
type SetEdits = { values: SetInputPatch; saves: Promise<void>[] };
export type SetEditor = {
  flush: () => SetEdits | null;
  hasDraft: () => boolean;
  trackWeight: (weight: number, saved: Promise<void>) => void;
};

export type SetRowProps = {
  item: WorkoutSet;
  /** "W" for warm-ups, otherwise the working-set ordinal. */
  label: string;
  weightUnit: WeightUnit;
  breathing: boolean;
  previous?: WorkoutSet;
  previousNumber?: number;
  locked: boolean;
  reuseBlocked: boolean;
  registerEditor: (setId: string, editor: SetEditor) => () => void;
  onUpdate: (setId: string, patch: SetInputPatch) => Promise<void>;
  onReuse: (setId: string, sourceSetId: string) => Promise<unknown>;
  onToggle: (set: WorkoutSet, patch: SetInputPatch) => Promise<void>;
  onMenu: (set: WorkoutSet) => void;
  onDelete: (set: WorkoutSet) => void;
  onTimer: (set: WorkoutSet, saves: Promise<void>[]) => Promise<void>;
  onRpe: (set: WorkoutSet) => void;
};

export const WorkoutSetRow = memo(function WorkoutSetRow({ item, label, weightUnit, breathing, previous, previousNumber, locked, reuseBlocked, registerEditor, onUpdate, onReuse, onToggle, onMenu, onDelete, onTimer, onRpe }: SetRowProps) {
  const s = useStyles();
  const { c } = useTheme();
  // Blur and finish can run before React renders the last keystroke.
  const [drafts, setDrafts] = useState<Drafts>({});
  const edits = useRef<Drafts>({});
  const [actionError, setError] = useState('');
  const error = drafts.weight?.error || drafts.reps?.error || actionError;
  const [reusing, setReusing] = useState(false);
  const warmup = isWarmup(item);
  const seconds = item.unit === 'seconds';
  const done = !!item.completed;
  const storedWeight = formatWeightValue(item.weight, weightUnit);

  const fail = (message: string) => (cause: unknown) => setError(cause instanceof Error ? cause.message : message);

  function setDraft(field: Field, draft?: Draft) {
    edits.current = { ...edits.current, [field]: draft };
    setDrafts(edits.current);
  }

  function change(field: Field, text: string) {
    const previous = edits.current[field];
    // The displayed number can be optimistic during a write or after a failed reload.
    setDraft(field, { text, mustSave: !!previous?.pending || previous?.mustSave });
  }

  function focus(field: Field) {
    setError('');
    const draft = edits.current[field];
    if (draft?.error) change(field, draft.text);
  }

  function parse(field: Field, text: string) {
    if (field === 'weight') {
      return parseWeightInput(text, weightUnit, item.weight) ?? `重量需介于 0–${weightUnit === 'lb' ? '4409 lb' : '2000 kg'}。`;
    }
    const value = Number(text);
    return text && Number.isInteger(value) && value >= 0 && value <= 1000 ? value : '次数或秒数需为 0–1000 的整数。';
  }

  function track(field: Field, value: number, saved: Promise<void>) {
    const draft = edits.current[field];
    if (!draft) return;
    const pending = { value, saved };
    setDraft(field, { text: draft.text, pending });
    // A late result belongs only to the draft that started this write.
    saved.then(() => {
      if (edits.current[field]?.pending === pending) setDraft(field);
    }, cause => {
      if (edits.current[field]?.pending !== pending) return;
      const label = field === 'weight' ? '重量' : seconds ? '秒数' : '次数';
      const message = cause instanceof Error && cause.message ? cause.message : '请重试。';
      setDraft(field, { text: draft.text, mustSave: true, error: `${label}未保存。${message}` });
    });
  }

  function commit(fields: Field[], submit?: (patch: SetInputPatch) => Promise<void>): SetEdits | null {
    const saves: Promise<void>[] = [];
    const values: SetInputPatch = {};
    const patch: SetInputPatch = {};
    for (const field of fields) {
      const draft = edits.current[field];
      if (!draft) continue;
      if (draft.error) return null;
      if (draft.pending) {
        values[field] = draft.pending.value;
        saves.push(draft.pending.saved);
        continue;
      }
      const value = parse(field, draft.text.trim());
      if (typeof value === 'string') {
        setDraft(field, { ...draft, error: value });
        return null;
      }
      if (!draft.mustSave && value === item[field]) setDraft(field);
      else patch[field] = value;
    }
    const changed = patch.weight !== undefined || patch.reps !== undefined;
    if (!submit && !changed) return { values, saves };
    const saved = submit ? submit(patch) : onUpdate(item.id, patch);
    if (patch.weight !== undefined) track('weight', patch.weight, saved);
    if (patch.reps !== undefined) track('reps', patch.reps, saved);
    if (!changed) saved.catch(fail('保存这组训练失败，请重试。'));
    return { values: { ...values, ...patch }, saves: [...saves, saved] };
  }

  useLayoutEffect(() => registerEditor(item.id, {
    flush: () => commit(['weight', 'reps']),
    hasDraft: () => !!(edits.current.weight || edits.current.reps),
    trackWeight: (weight, saved) => track('weight', weight, saved),
  }));

  function toggle() {
    if (commit(['weight', 'reps'], patch => onToggle(item, patch))) Keyboard.dismiss();
  }

  async function startTimer() {
    const result = commit(['weight', 'reps']);
    if (!result) return;
    Keyboard.dismiss();
    try {
      await onTimer({ ...item, ...result.values }, result.saves);
    } catch (cause) {
      fail('保存这组训练失败，请重试。')(cause);
    }
  }

  async function reuse() {
    if (!previous || reusing || reuseBlocked || locked || done) return;
    setReusing(true);
    setError('');
    try {
      // A late blur must wait for the chosen values instead of resubmitting the old text.
      const saved = onReuse(item.id, previous.id).then(() => undefined);
      track('weight', previous.weight, saved);
      track('reps', previous.reps, saved);
      await saved;
    } catch (cause) {
      fail('沿用上次失败，请重试。')(cause);
    } finally {
      setReusing(false);
    }
  }

  const previousTarget = previous ? targetLabel(previous.reps, previous.unit) : '';
  const previousValue = previous && previous.weight > 0 ? `${formatWeight(previous.weight, weightUnit)} ${seconds ? '·' : '×'} ${previousTarget}` : previousTarget;
  const busy = locked || reusing;
  const showRpe = !warmup && !breathing && (done || item.rpe != null);

  return <View style={s.wrap}>
    <View style={[s.row, done && s.rowDone, warmup && !done && s.rowWarmup]}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${warmup ? '热身组' : `第 ${label} 组`}，更多操作`} accessibilityHint="长按删除这一组" disabled={busy}
        onPress={() => onMenu(item)} onLongPress={() => onDelete(item)} style={({ pressed }) => [s.number, pressed && { opacity: 0.6 }]}>
        <Text style={[type.bodyStrong, { color: warmup ? c.warning : done ? c.success : c.textMuted }]}>{label}</Text>
      </Pressable>
      {!breathing ? <View style={s.cell}>
        <TextInput accessibilityLabel={`${warmup ? '热身组' : `第 ${label} 组`}重量，${weightUnit === 'lb' ? '磅' : '千克'}`} editable={!busy} value={drafts.weight?.text ?? storedWeight}
          onFocus={() => focus('weight')} onChangeText={text => change('weight', text)} onBlur={() => commit(['weight'])}
          keyboardType="decimal-pad" selectTextOnFocus style={[s.input, done && s.inputDone]} />
        <Txt variant="caption" tone="faint" style={s.unit}>{weightUnit}</Txt>
      </View> : null}
      <View style={s.cell}>
        <TextInput accessibilityLabel={`${warmup ? '热身组' : `第 ${label} 组`}${seconds ? '秒数' : '次数'}`} editable={!busy} value={drafts.reps?.text ?? String(item.reps)}
          onFocus={() => focus('reps')} onChangeText={text => change('reps', text)} onBlur={() => commit(['reps'])}
          keyboardType="number-pad" selectTextOnFocus style={[s.input, done && s.inputDone]} />
        <Txt variant="caption" tone="faint" style={s.unit}>{seconds ? '秒' : '次'}</Txt>
      </View>
      <Pressable accessibilityRole="checkbox" accessibilityLabel={`完成第 ${label} 组`} accessibilityState={{ checked: done, disabled: busy }} disabled={busy}
        onPress={toggle} style={({ pressed }) => [s.check, done && s.checked, pressed && { opacity: 0.7 }]}>
        <Ionicons name="checkmark" size={22} color={done ? c.onSuccess : c.textFaint} />
      </Pressable>
    </View>
    {!done && previous || showRpe || (seconds && !done) ? <View style={s.extras}>
      {!done && previous ? <Pressable accessibilityRole="button" accessibilityLabel={`第 ${label} 组沿用上次第 ${previousNumber} 组，${previousValue}`} accessibilityState={{ disabled: busy || reuseBlocked, busy: reusing }}
        disabled={busy || reuseBlocked} onPress={() => { void reuse(); }} style={({ pressed }) => [s.pill, (busy || reuseBlocked) && { opacity: 0.45 }, pressed && { opacity: 0.7 }]}>
        <Ionicons name="return-down-forward" size={14} color={c.data} />
        <Txt variant="caption" tone="data" style={s.pillText} numberOfLines={1}>{reusing ? '正在沿用…' : `沿用上次 · ${previousValue}`}</Txt>
      </Pressable> : null}
      {seconds && !done ? <Pressable accessibilityRole="button" accessibilityLabel={`${breathing ? '呼吸引导' : '计时'} ${item.reps} 秒`} disabled={busy} onPress={startTimer} style={({ pressed }) => [s.pill, s.pillAccent, pressed && { opacity: 0.7 }]}>
        <Ionicons name={breathing ? 'leaf-outline' : 'timer-outline'} size={14} color={c.accentText} />
        <Txt variant="caption" tone="accent" style={s.pillText}>{breathing ? '呼吸引导' : '计时'} {item.reps} 秒</Txt>
      </Pressable> : null}
      {showRpe ? <Pressable accessibilityRole="button" accessibilityLabel={item.rpe != null ? `第 ${label} 组 RPE ${item.rpe}，点按修改` : `记录第 ${label} 组 RPE`} onPress={() => onRpe(item)} style={({ pressed }) => [s.pill, s.pillNeutral, pressed && { opacity: 0.7 }]}>
        <Txt variant="caption" tone={item.rpe != null ? 'default' : 'muted'} style={s.pillText}>{item.rpe != null ? `RPE ${item.rpe}` : '+ RPE'}</Txt>
      </Pressable> : null}
    </View> : null}
    {error ? <Txt variant="caption" tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive" style={{ paddingHorizontal: space.xs }}>{error}</Txt> : null}
  </View>;
});

const useStyles = makeStyles(c => ({
  wrap: { gap: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: 4, borderRadius: radius.md },
  rowDone: { backgroundColor: c.successSoft },
  rowWarmup: { backgroundColor: c.warningSoft },
  number: { width: 32, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  cell: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 4 },
  input: { flex: 1, minWidth: 40, height: 44, borderRadius: radius.sm, backgroundColor: c.surfaceAlt, color: c.text, textAlign: 'center', fontSize: 17, fontWeight: '800', fontVariant: ['tabular-nums'], paddingVertical: 0 },
  inputDone: { backgroundColor: c.surface },
  unit: { width: 18, fontSize: 11 },
  check: { width: 44, height: 44, borderRadius: 22, borderWidth: 1.5, borderColor: c.border, alignItems: 'center', justifyContent: 'center', backgroundColor: c.surface },
  checked: { backgroundColor: c.success, borderColor: c.success },
  extras: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingLeft: 40 },
  pill: { minHeight: 32, flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: c.dataSoft, maxWidth: '100%' },
  pillAccent: { backgroundColor: c.accentSoft },
  pillNeutral: { backgroundColor: c.surfaceAlt },
  pillText: { fontWeight: '700', flexShrink: 1 },
}));
