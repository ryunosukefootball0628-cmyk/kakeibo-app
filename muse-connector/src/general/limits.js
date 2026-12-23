// AI から読み書きできる量の上限。
//
// Firestore の 1 日の無料枠 (読み取り 5 万回・書き込み 2 万回) は、アプリの利用者全員で分け合っている。
// AI は同じ質問で何度も読み直すことがあるので、1 人の AI の使いすぎで、ほかの人がアプリを使えなくならない
// ようにする。アプリの画面から使う分は数えない
import { ToolError } from '../mcp.js';

/** 1 人が 1 日に AI から読み書きできる件数 */
export const DAILY_LIMITS = { reads: 5000, writes: 200 };

/** 1 人が作れるつながりの数 */
export const MAX_CONNECTIONS = 5;

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** 件数を数える日 (YYYY-MM-DD)。Firestore の無料枠と同じく、太平洋時間の 0 時で切り替える */
export const usageDay = (now) => dayFormat.format(now);

const RESET = '日本時間の 16 時 (冬は 17 時) ごろに、また使えるようになります。家計簿アプリの画面からは、ふだんどおり使えます';

/**
 * records.js の meter。1 回の要求の中で読み書きした件数を数え、上限で止める。
 * @param {{ reads: number, writes: number }} before この要求より前に、今日使った件数
 * @param {{ reads: number, writes: number }} [limits]
 */
export function createMeter(before, limits = DAILY_LIMITS) {
  const used = { reads: 0, writes: 0 };
  return {
    used,
    checkReads() {
      const left = limits.reads - before.reads - used.reads;
      if (left <= 0) throw new ToolError(`今日 AI から読める件数 (${limits.reads} 件) の上限に達しました。${RESET}`);
      return left;
    },
    addReads(count) {
      // Firestore は、1 件も見つからない読み取りも 1 回と数える
      used.reads += Math.max(count, 1);
    },
    spendWrite() {
      if (before.writes + used.writes >= limits.writes) {
        throw new ToolError(`今日 AI から追加・訂正できる件数 (${limits.writes} 件) の上限に達しました。${RESET}`);
      }
      used.writes += 1;
    },
  };
}
