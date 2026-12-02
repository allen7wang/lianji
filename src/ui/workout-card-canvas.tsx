'use dom';

import type { DOMProps } from 'expo/dom';
import { useCallback, useRef, useState } from 'react';
import type { WorkoutCard } from '@/lib/workout-card';

const width = 960;
const ink = '#151515';
const muted = '#5e5951';
const accent = '#ff5a1f';
const font = 'system-ui, "PingFang SC", "Noto Sans CJK SC", sans-serif';

function draw(canvas: HTMLCanvasElement, card: WorkoutCard) {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('此设备无法生成图片。');
  const contentEnd = card.rows.length ? 576 + card.rows.length * 82 + (card.omitted ? 52 : 0) : 478;
  canvas.width = width;
  canvas.height = contentEnd + 38;
  const text = (value: string, x: number, y: number, size: number, bold = false, color = ink, limit = width - x - 52) => {
    ctx.fillStyle = color;
    ctx.font = `${bold ? 700 : 400} ${size}px ${font}`;
    if (ctx.measureText(value).width > limit) {
      let shorter = '';
      for (const char of value) {
        if (ctx.measureText(shorter + char + '…').width > limit) break;
        shorter += char;
      }
      value = shorter + '…';
    }
    ctx.fillText(value, x, y);
  };
  ctx.fillStyle = '#f4f2ee';
  ctx.fillRect(0, 0, width, canvas.height);
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, 15, canvas.height);
  text('练迹  /  TRAIL', 56, 78, 33, true);
  text(card.day, 678, 77, 30, false, muted);
  text(card.title, 54, 197, 70, true);
  ctx.fillStyle = ink;
  ctx.fillRect(56, 229, width - 112, 3);
  text('完成工作组', 56, 293, 29, false, muted);
  text('训练时长', 500, 293, 29, false, muted);
  text(`${card.workingSets} 组`, 56, 357, 54, true, ink, 415);
  text(card.duration, 500, 357, 44, true);
  text('负重容量', 56, 413, 29, false, muted);
  text(card.timedSeconds ? '计时工作组总时长' : '训练动作', 500, 413, 29, false, muted);
  text(card.volume, 56, 468, 39, true, ink, 410);
  text(card.timedSeconds ? `${card.timedSeconds} 秒` : `${card.exerciseCount} 个`, 500, 468, 39, true);
  if (card.rows.length) {
    ctx.fillStyle = '#d3cdc3';
    ctx.fillRect(56, 515, width - 112, 2);
    text('动作摘要', 56, 573, 31, true);
    card.rows.forEach((row, index) => {
      const y = 632 + index * 82;
      text(row.name, 56, y, 33, true, ink, 626);
      text(`${row.sets} 组`, 746, y, 33, true);
      text([row.reps && `${row.reps} 次`, row.seconds && `${row.seconds} 秒`].filter(Boolean).join(' · '), 56, y + 32, 25, false, muted);
    });
    if (card.omitted) text(`另有 ${card.omitted} 个动作计入总数`, 56, contentEnd, 26, false, muted);
  }
}

export default function WorkoutCardCanvas({ card, onSave, web }: {
  card: WorkoutCard; onSave: (png: string) => Promise<void>; web: boolean; dom?: DOMProps;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [ready, setReady] = useState(false);
  const renderCanvas = useCallback((node: HTMLCanvasElement | null) => {
    canvas.current = node;
    if (!node) return;
    try {
      draw(node, card);
      setReady(true);
      setStatus('');
    } catch {
      setReady(false);
      setStatus('图片预览失败，请返回后重试。');
    }
  }, [card]);
  async function save() {
    if (!canvas.current || !ready || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setStatus('');
    try {
      const png = canvas.current.toDataURL('image/png');
      if (!png.startsWith('data:image/png;base64,')) throw new Error('无法生成 PNG 图片，请重试。');
      await onSave(png);
      setStatus(web ? '已发起 PNG 下载。' : '系统分享面板已关闭。');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '导出失败，请重试。');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const description = [card.title, card.day, card.duration, `工作组 ${card.workingSets} 组`, `容量 ${card.volume}`,
    card.timedSeconds ? `计时 ${card.timedSeconds} 秒` : `${card.exerciseCount} 个动作`,
    ...card.rows.map(row => [row.name, `${row.sets} 组`, row.reps && `${row.reps} 次`, row.seconds && `${row.seconds} 秒`].filter(Boolean).join(' ')),
    card.omitted && `另有 ${card.omitted} 个动作计入总数`].filter(Boolean).join('，');
  return <div style={{ width: '100%', maxWidth: 640, margin: '0 auto', fontFamily: font }}>
    <canvas ref={renderCanvas} role="img" aria-label={description} style={{ width: '100%', height: 'auto', display: 'block', borderRadius: 16, border: '1px solid #d3cdc3', boxSizing: 'border-box' }} />
    <button type="button" onClick={save} disabled={busy || !ready} style={{ marginTop: 16, width: '100%', minHeight: 50,
      background: accent, borderRadius: 16, border: 0, color: ink, font: `700 16px ${font}`, cursor: 'pointer' }}>
      {busy ? '正在导出…' : web ? '下载 PNG 训练卡' : '保存或分享 PNG 训练卡'}
    </button>
    {status && <p role="status" style={{ padding: 10, background: '#f4f2ee', color: ink, borderRadius: 8 }}>{status}</p>}
  </div>;
}
