// AI エージェントに見せるツール。どれも記録を読むだけで、追加・変更・削除はしない。
// 記録は source (個人用の家計簿の firestore.js か、試験用の架空のデータの sample-data.js) から受け取る。
// source は getTransactions(最初の月, 最後の月) で、その期間の記録を次の形の配列で返す:
//   { date: 'YYYY-MM-DD', type: 'income' | 'expense', amount: 円 (整数),
//     category: カテゴリ名, paymentMethod: 支払い方法名, memo: メモ (無ければ '') }
// 3 つ目の引数に { amountsOnly: true } を渡したときは、date・type・amount だけでよい
import { ToolInputError } from './mcp.js';
import { addMonths, currentMonthJst } from './months.js';

const MONTH_PATTERN = '^\\d{4}-(0[1-9]|1[0-2])$';
const MONTH = new RegExp(MONTH_PATTERN);

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const monthProperty = (description) => ({ type: 'string', pattern: MONTH_PATTERN, description });

function readMonth(args, key, now) {
  const value = args[key];
  if (value === undefined || value === null || value === '') return currentMonthJst(now());
  if (typeof value !== 'string' || !MONTH.test(value)) {
    throw new ToolInputError(`${key} は YYYY-MM の形 (例: 2026-12) で指定してください`);
  }
  return value;
}

function readInteger(args, key, min, max, fallback) {
  let value = args[key];
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ToolInputError(`${key} は ${min}〜${max} の整数で指定してください`);
  }
  return value;
}

function readText(args, key, maxLength) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new ToolInputError(`${key} は ${maxLength} 文字以内の文字列で指定してください`);
  }
  return value.trim() || undefined;
}

function readType(args) {
  const value = args.type;
  if (value === undefined || value === null || value === '') return undefined;
  if (value !== 'income' && value !== 'expense') {
    throw new ToolInputError('type は income (収入) か expense (支出) で指定してください');
  }
  return value;
}

const sum = (transactions) => transactions.reduce((total, t) => total + t.amount, 0);

/** 金額の大きい順に、key ごとの合計を並べる */
function totalsBy(transactions, key, label, total) {
  const totals = new Map();
  for (const t of transactions) totals.set(t[key], (totals.get(t[key]) ?? 0) + t.amount);
  return [...totals]
    .sort((a, b) => b[1] - a[1])
    .map(([name, amount]) => ({
      [label]: name,
      amount,
      ...(total === undefined ? {} : { sharePercent: total > 0 ? Math.round((amount / total) * 1000) / 10 : 0 }),
    }));
}

/**
 * @param {{ getTransactions(from: string, to: string): Promise<Array<object>>, note?: string }} source
 * @param {{ now?: () => Date }} [options]
 */
export function createTools(source, { now = () => new Date() } = {}) {
  // 試験用のデータなどで、AI が本物と取り違えないよう、どの結果にも但し書きを付ける
  const withNote = (output) => (source.note ? { note: source.note, ...output } : output);

  return [
    {
      name: 'get_month_summary',
      title: '月の収支のまとめ',
      description:
        '指定した月の収入・支出・収支 (収入 − 支出) の合計と、支出のカテゴリ別・支払い方法別の内訳、収入のカテゴリ別の内訳を返します。金額は円です。',
      inputSchema: {
        type: 'object',
        properties: { month: monthProperty('対象の月 (YYYY-MM)。省略すると日本時間の今月') },
        additionalProperties: false,
      },
      annotations: READ_ONLY,
      async run(args) {
        const month = readMonth(args, 'month', now);
        const transactions = await source.getTransactions(month, month);
        const incomes = transactions.filter((t) => t.type === 'income');
        const expenses = transactions.filter((t) => t.type === 'expense');
        const income = sum(incomes);
        const expense = sum(expenses);
        return withNote({
          month,
          income,
          expense,
          balance: income - expense,
          transactionCount: transactions.length,
          expenseByCategory: totalsBy(expenses, 'category', 'category', expense),
          expenseByPaymentMethod: totalsBy(expenses, 'paymentMethod', 'paymentMethod'),
          incomeByCategory: totalsBy(incomes, 'category', 'category'),
        });
      },
    },
    {
      name: 'list_transactions',
      title: '記録の一覧',
      description:
        '指定した月の記録 (日付・収入か支出か・カテゴリ・支払い方法・金額・メモ) を、新しい日付から順に返します。収入か支出か・カテゴリ名・メモの言葉で絞り込めます。',
      inputSchema: {
        type: 'object',
        properties: {
          month: monthProperty('対象の月 (YYYY-MM)。省略すると日本時間の今月'),
          type: { type: 'string', enum: ['income', 'expense'], description: 'income は収入、expense は支出。省略すると両方' },
          category: { type: 'string', maxLength: 50, description: 'カテゴリ名 (一部でもよい)。例: 食費' },
          keyword: { type: 'string', maxLength: 100, description: 'メモに含まれる言葉' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: '返す件数の上限 (省略すると 50)' },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY,
      async run(args) {
        const month = readMonth(args, 'month', now);
        const type = readType(args);
        const category = readText(args, 'category', 50);
        const keyword = readText(args, 'keyword', 100);
        const limit = readInteger(args, 'limit', 1, 200, 50);

        const matched = (await source.getTransactions(month, month))
          .filter((t) => !type || t.type === type)
          .filter((t) => !category || t.category.includes(category))
          .filter((t) => !keyword || t.memo.includes(keyword))
          .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
        return withNote({
          month,
          matchedCount: matched.length,
          matchedIncome: sum(matched.filter((t) => t.type === 'income')),
          matchedExpense: sum(matched.filter((t) => t.type === 'expense')),
          shownCount: Math.min(limit, matched.length),
          transactions: matched.slice(0, limit),
        });
      },
    },
    {
      name: 'get_monthly_trend',
      title: '月ごとの推移',
      description: '直近の数か月について、月ごとの収入・支出・収支 (収入 − 支出) を古い月から順に返します。金額は円です。',
      inputSchema: {
        type: 'object',
        properties: {
          months: { type: 'integer', minimum: 1, maximum: 24, description: '何か月分か (省略すると 6)' },
          endMonth: monthProperty('最後の月 (YYYY-MM)。省略すると日本時間の今月'),
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY,
      async run(args) {
        const months = readInteger(args, 'months', 1, 24, 6);
        const endMonth = readMonth(args, 'endMonth', now);
        const startMonth = addMonths(endMonth, -(months - 1));
        // 長い期間を読むことがあるので、合計に要る項目だけを受け取る
        const transactions = await source.getTransactions(startMonth, endMonth, { amountsOnly: true });
        const rows = [];
        for (let i = 0; i < months; i += 1) {
          const month = addMonths(startMonth, i);
          const inMonth = transactions.filter((t) => t.date.startsWith(`${month}-`));
          const income = sum(inMonth.filter((t) => t.type === 'income'));
          const expense = sum(inMonth.filter((t) => t.type === 'expense'));
          rows.push({ month, income, expense, balance: income - expense });
        }
        return withNote({ months: rows });
      },
    },
  ];
}
