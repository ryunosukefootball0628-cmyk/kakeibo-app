// 試験用の架空のデータ。本物の家計簿を渡さずに、AI エージェントからつながるかを確かめるために使う。
// 同じ月を何度読んでも同じ記録になるよう、月から決まる乱数で作る。日本時間の今日より後の記録は返さない
import { addMonths, todayJst } from './months.js';

// [日, 種類, カテゴリ, 支払い方法, 金額, メモ]
const MONTHLY = [
  [1, 'expense', '住居費', '銀行口座', 65000, '家賃'],
  [5, 'expense', '通信費', 'クレジットカード', 4980, 'スマホ代'],
  [12, 'expense', '水道光熱費', '銀行口座', 8200, '電気・ガス代'],
  [25, 'income', '給与', '銀行口座', 215000, '給料'],
];

// [カテゴリ, 支払い方法, 最小, 最大, メモの候補]
const DAILY = [
  ['食費', '現金', 300, 2500, ['スーパー', 'コンビニ', 'パン屋']],
  ['食費', 'クレジットカード', 800, 4000, ['外食', 'ランチ']],
  ['日用品', '現金', 200, 1800, ['ドラッグストア', '100円ショップ']],
  ['交通費', 'クレジットカード', 160, 1200, ['電車', 'バス']],
  ['娯楽', 'クレジットカード', 1000, 6000, ['映画', '本', 'ゲーム']],
];
const DAILY_COUNT = 14;

/** 月の文字列から決まる乱数 (mulberry32) */
function randomFor(month) {
  let seed = [...month].reduce((hash, c) => Math.imul(hash ^ c.charCodeAt(0), 16777619), 2166136261);
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleMonth(month) {
  const random = randomFor(month);
  const pick = (items) => items[Math.floor(random() * items.length)];
  const day = (d) => `${month}-${String(d).padStart(2, '0')}`;

  const transactions = MONTHLY.map(([d, type, category, paymentMethod, amount, memo]) => ({
    date: day(d),
    type,
    category,
    paymentMethod,
    amount,
    memo,
  }));
  for (let i = 0; i < DAILY_COUNT; i += 1) {
    const [category, paymentMethod, min, max, memos] = pick(DAILY);
    transactions.push({
      date: day(1 + Math.floor(random() * 28)),
      type: 'expense',
      category,
      paymentMethod,
      amount: Math.round((min + random() * (max - min)) / 10) * 10,
      memo: pick(memos),
    });
  }
  return transactions;
}

/** @param {{ now?: () => Date }} [options] */
export function createSampleSource({ now = () => new Date() } = {}) {
  return {
    note: 'これは試験用の架空のデータです。本物の家計簿の記録ではありません。',
    async getTransactions(fromMonth, toMonth) {
      const today = todayJst(now());
      const transactions = [];
      for (let month = fromMonth; month <= toMonth; month = addMonths(month, 1)) {
        transactions.push(...sampleMonth(month).filter((t) => t.date <= today));
      }
      return transactions;
    },
  };
}
