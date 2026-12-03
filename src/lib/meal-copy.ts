import type { SQLiteDatabase } from 'expo-sqlite';
import { meals } from './nutrition';
import type { FoodEntry } from './types';
import { withWriteTransaction } from './write-transaction';

export const mealScales = [0.5, 1, 1.5, 2] as const;
const fields = ['calories', 'protein', 'carbs', 'fat'] as const;

export function scaleFood(entry: FoodEntry, factor: number) {
  const scale = (value: number) => factor === 1 ? value : Math.round(value * factor * 10) / 10;
  return {
    name: entry.name, portion: factor === 1 ? entry.portion : `${factor} × ${entry.portion}`,
    calories: scale(entry.calories), protein: scale(entry.protein), carbs: scale(entry.carbs), fat: scale(entry.fat),
  };
}

export async function copyMeal(db: SQLiteDatabase, source: FoodEntry[], factor: number, meal: string, batchId: string) {
  if (!source.length || !mealScales.some(n => n === factor) || !meals.some(m => m === meal)) throw new Error('请选择食物、份量和目标餐次。');
  const loggedAt = new Date().toISOString();
  await withWriteTransaction(db, async tx => {
    for (const [index, entry] of source.entries()) {
      const original = await tx.getFirstAsync<FoodEntry>('SELECT * FROM food_entries WHERE id = ?', entry.id);
      if (!original || original.loggedAt !== entry.loggedAt || original.meal !== entry.meal || original.name !== entry.name ||
        original.portion !== entry.portion || fields.some(key => original[key] !== entry[key])) throw new Error('原餐记录已变更，请重新打开预览。');
      const scaled = scaleFood(original, factor);
      if (fields.some(key => !Number.isFinite(scaled[key]) || scaled[key] < 0 || scaled[key] > 10000)) throw new Error('换算后的单项营养数据超出可记录范围。');
      const targetId = `${batchId}/${index}`;
      const existing = await tx.getFirstAsync<FoodEntry>('SELECT * FROM food_entries WHERE id = ?', targetId);
      if (existing) {
        if (existing.meal !== meal || existing.name !== scaled.name || existing.portion !== scaled.portion ||
          fields.some(key => existing[key] !== scaled[key])) throw new Error('本次复用已保存，请先查看今天的记录。');
        continue;
      }
      await tx.runAsync(`INSERT INTO food_entries (id, loggedAt, meal, name, portion, calories, protein, carbs, fat)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, targetId, loggedAt, meal, scaled.name,
        scaled.portion, scaled.calories, scaled.protein, scaled.carbs, scaled.fat);
    }
  });
}
