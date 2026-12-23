// 月と日付の計算。家計簿の日付 (YYYY-MM-DD) は日本時間で記録しているので、今日・今月も日本時間で決める

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 日本時間の今日 (YYYY-MM-DD) */
export function todayJst(now) {
  return new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 日本時間の今月 (YYYY-MM) */
export function currentMonthJst(now) {
  return todayJst(now).slice(0, 7);
}

/** YYYY-MM-DD の形で、実際にある日付か (2026-02-30 などは false) */
export function isRealDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** YYYY-MM-DD を n 日ずらす (n は負でもよい) */
export function addDays(date, n) {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + n);
  return shifted.toISOString().slice(0, 10);
}

/** YYYY-MM を n か月ずらす (n は負でもよい) */
export function addMonths(month, n) {
  const [year, monthNumber] = month.split('-').map(Number);
  const index = year * 12 + (monthNumber - 1) + n;
  const y = Math.floor(index / 12);
  const m = index - y * 12 + 1;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
}
