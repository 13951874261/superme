export interface HabitState {
  sleep: boolean;
  diet: boolean;
  exercise: boolean;
  goodDeed: boolean;
}

export const EMPTY_HABIT_STATE: HabitState = {
  sleep: false,
  diet: false,
  exercise: false,
  goodDeed: false,
};

export function normalizeHabitState(raw: unknown): HabitState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    sleep: Boolean(obj.sleep),
    diet: Boolean(obj.diet),
    exercise: Boolean(obj.exercise),
    goodDeed: Boolean(obj.goodDeed),
  };
}

export async function fetchHabitsForMonth(month: string): Promise<Record<string, HabitState>> {
  const res = await fetch(`/api/habits?month=${encodeURIComponent(month)}`, {
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || data?.message || `获取习惯打卡记录失败（HTTP ${res.status}）`);
  }
  const items = data?.items && typeof data.items === 'object' ? (data.items as Record<string, unknown>) : {};
  const normalized: Record<string, HabitState> = {};
  for (const [date, state] of Object.entries(items)) {
    normalized[date] = normalizeHabitState(state);
  }
  return normalized;
}

export async function saveHabitsForDate(date: string, habits: HabitState): Promise<HabitState> {
  const res = await fetch('/api/habits', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date, habits: normalizeHabitState(habits) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || data?.message || `保存习惯打卡失败（HTTP ${res.status}）`);
  }
  return normalizeHabitState(data?.habits ?? habits);
}
