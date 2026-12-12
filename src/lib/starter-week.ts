import { matchingPrograms, type ProgramGear } from './program-calendar';
import { trainingPrograms } from './plan-templates';

// Explicit catalog references keep a new template from silently changing the starter guide.
const starters = {
  '入门': 'beginner-ab',
  '半马': 'half-marathon-strength',
  '全马': 'marathon-strength',
  '骑行': 'cycling-strength',
  '铁三': 'triathlon-strength',
  '登山': 'hiking-strength',
} as const;
export type StarterGoal = keyof typeof starters;
export const starterGoals = Object.keys(starters) as StarterGoal[];

export function recommendStarter(goal: StarterGoal, gear: ProgramGear) {
  const atHome = gear !== '健身房';
  const id = atHome ? (gear === '徒手' ? 'home-bodyweight' : 'home-dumbbell') : starters[goal];
  const fallback = atHome && goal !== '入门';
  const program = trainingPrograms.find(item => item.id === id);
  if (!program?.days.length || !matchingPrograms(program.sport ? '专项力量' : '入门力量', gear, '全部项目').includes(program)) {
    throw new Error('首周模板与器械不匹配。');
  }
  return { program, fallback };
}

export function starterWeekdays(firstDay: number, count: 1 | 2) {
  return count === 1 ? [firstDay] : [firstDay, (firstDay + 3) % 7];
}
