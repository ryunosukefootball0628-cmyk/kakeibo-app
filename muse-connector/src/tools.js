// AI エージェントに見せるツール。記録を読むツールと、書き込める source のときだけ出す、追加・訂正のツールがある。
// 元に戻せない削除のツールは置かない。
//
// 記録は source (個人用の家計簿の firestore.js か、試験用の架空のデータの sample-data.js) から受け取る。
// source は getTransactions(最初の月, 最後の月) で、その期間の記録を次の形の配列で返す:
//   { id: 記録の ID (訂正するときに使う。架空のデータには無い),
//     date: 'YYYY-MM-DD', type: 'income' | 'expense', amount: 円 (整数),
//     category: カテゴリ名, paymentMethod: 支払い方法名, memo: メモ (無ければ '') }
// 3 つ目の引数に { amountsOnly: true } を渡したときは、date・type・amount だけでよい。
// 書き込める source は writer を持つ (firestore.js の「書き込み」の節)。サービスアカウントにはデータベースの
// ルールが効かないので、書き込む値はここで firestore.rules の isTransaction とアプリの入力画面と同じように確かめる
import { ToolError, ToolInputError } from './mcp.js';
import { addMonths, currentMonthJst, isRealDate, todayJst } from './months.js';

const MONTH_PATTERN = '^\\d{4}-(0[1-9]|1[0-2])$';
const MONTH = new RegExp(MONTH_PATTERN);

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** 新しい記録を足すだけで、今ある記録は変えない */
const ADDITIVE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** 今ある記録を書き換える */
const OVERWRITING = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

/** 金額とメモの上限 (firestore.rules・src/utils/money.ts と同じ) */
const MAX_AMOUNT = 1_000_000_000_000;
const MAX_MEMO_LENGTH = 1000;

const TYPE_LABEL = { income: '収入', expense: '支出' };
const KIND_LABEL = { cash: '現金', bank: '銀行口座', credit_card: 'クレジットカード' };

const isBlank = (value) => value === undefined || value === null || value === '';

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

function readDate(args) {
  if (isBlank(args.date)) return undefined;
  if (!isRealDate(args.date)) throw new ToolInputError('date は実際にある日付を YYYY-MM-DD の形 (例: 2026-12-01) で指定してください');
  return args.date;
}

/** 書き込むメモ。指定が無ければ undefined、空なら '' */
function readMemo(args) {
  if (args.memo === undefined || args.memo === null) return undefined;
  return readText(args, 'memo', MAX_MEMO_LENGTH) ?? '';
}

/** 全角・半角や大文字・小文字の違いは、同じ名前とみなす */
const normalizeName = (name) => String(name).normalize('NFKC').trim().toLowerCase();

/** 名前で指定されたカテゴリ・支払い方法を選ぶ。似た名前で代わりに記録せず、選べる名前を伝えて選び直してもらう */
function findByName(items, args, key, label) {
  const name = readText(args, key, 100);
  if (!name) throw new ToolInputError(`${key} に${label}の名前を指定してください。選べる名前: ${listNames(items)}`);
  const found = items.filter((item) => normalizeName(item.name) === normalizeName(name));
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    // 全角・半角などだけが違う名前が並んでいるときは、文字どおり一致するものを選ぶ
    const exact = found.filter((item) => item.name === name);
    if (exact.length === 1) return exact[0];
    throw new ToolInputError(`「${name}」という${label}が複数あり、どれか決められません。家計簿アプリで名前を変えてください`);
  }
  throw new ToolInputError(`「${name}」という${label}はありません。選べる名前: ${listNames(items)}`);
}

const listNames = (items) => items.map((item) => item.name).join('、') || '(なし)';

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

  const readTools = [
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
        '指定した月の記録 (ID・日付・収入か支出か・カテゴリ・支払い方法・金額・メモ) を、新しい日付から順に返します。収入か支出か・カテゴリ名・メモの言葉で絞り込めます。',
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
  return source.writer ? [...readTools, ...createWriteTools(source, now)] : readTools;
}

const dateProperty = (description) => ({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description });
const amountProperty = (description) => ({ type: 'integer', minimum: 1, maximum: MAX_AMOUNT, description });

/** 記録を追加・訂正するツールと、そのために選べる名前を調べるツール */
function createWriteTools(source, now) {
  const { writer } = source;

  return [
    {
      name: 'list_entry_options',
      title: '選べるカテゴリと支払い方法',
      description: '記録を追加・訂正するときに選べる、支出のカテゴリ・収入のカテゴリ・支払い方法の名前を返します。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: READ_ONLY,
      async run() {
        const { categories, paymentMethods } = await writer.getEntryOptions();
        const namesOf = (type) => categories.filter((c) => c.type === type).map((c) => c.name);
        return {
          today: todayJst(now()),
          expenseCategories: namesOf('expense'),
          incomeCategories: namesOf('income'),
          paymentMethods: paymentMethods.map((m) => ({ name: m.name, kind: KIND_LABEL[m.kind] ?? m.kind })),
        };
      },
    },
    {
      name: 'add_transaction',
      title: '記録の追加',
      description:
        '家計簿に収入か支出の記録を 1 件追加し、追加した記録を返します。利用者がはっきり頼んだときだけ使います。金額・カテゴリ・支払い方法が分からないときは、推測せず利用者に聞いてください。勤務先の給料と定期支出は、見込みと突き合わせるための情報が付かないので、家計簿アプリの専用の画面で記録するよう勧めてください。',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['income', 'expense'], description: 'income は収入、expense は支出' },
          amount: amountProperty('金額 (円)。1 以上の整数'),
          category: { type: 'string', maxLength: 100, description: 'カテゴリの名前 (list_entry_options にあるもの)。例: 食費' },
          paymentMethod: { type: 'string', maxLength: 100, description: '支払い方法の名前 (list_entry_options にあるもの)。例: 現金' },
          date: dateProperty('日付 (YYYY-MM-DD)。省略すると日本時間の今日'),
          memo: { type: 'string', maxLength: MAX_MEMO_LENGTH, description: 'メモ (店の名前や買った物など)' },
          allowDuplicate: {
            type: 'boolean',
            description: 'まったく同じ内容の記録が既にあっても追加するか。利用者に、別の記録だと確かめたときだけ true にします',
          },
        },
        required: ['type', 'amount', 'category', 'paymentMethod'],
        additionalProperties: false,
      },
      annotations: ADDITIVE,
      async run(args) {
        const type = readType(args);
        if (!type) throw new ToolInputError('type に income (収入) か expense (支出) を指定してください');
        const amount = readInteger(args, 'amount', 1, MAX_AMOUNT);
        if (amount === undefined) throw new ToolInputError('amount に金額 (円) を指定してください');
        const date = readDate(args) ?? todayJst(now());
        const memo = readMemo(args) ?? '';
        const { allowDuplicate } = args;
        if (!isBlank(allowDuplicate) && typeof allowDuplicate !== 'boolean') {
          throw new ToolInputError('allowDuplicate は true か false で指定してください');
        }

        const { categories, paymentMethods } = await writer.getEntryOptions();
        const category = findByName(categories.filter((c) => c.type === type), args, 'category', `${TYPE_LABEL[type]}のカテゴリ`);
        const paymentMethod = findByName(paymentMethods, args, 'paymentMethod', '支払い方法');

        // 応答が届かずに送り直されたときなどに、同じ記録が二重に付かないようにする
        if (allowDuplicate !== true) {
          const month = date.slice(0, 7);
          const same = (await source.getTransactions(month, month)).find(
            (t) =>
              t.date === date &&
              t.type === type &&
              t.amount === amount &&
              t.category === category.name &&
              t.paymentMethod === paymentMethod.name &&
              t.memo === memo,
          );
          if (same) {
            throw new ToolError(
              `まったく同じ内容の記録が既にあるので、追加しませんでした (ID: ${same.id})。別の記録だと利用者に確かめたら、allowDuplicate を true にしてもう一度追加してください`,
            );
          }
        }

        const added = await writer.addTransaction({
          type,
          date,
          amount,
          categoryId: category.id,
          paymentMethodId: paymentMethod.id,
          memo: memo || undefined,
        });
        return { added };
      },
    },
    {
      name: 'update_transaction',
      title: '記録の訂正',
      description:
        '今ある記録 1 件の、日付・金額・カテゴリ・支払い方法・メモのうち、指定した項目だけを書き換え、変更の前と後を返します。利用者がはっきり頼んだときだけ使います。id は list_transactions で調べます。収入と支出の入れ替えと、記録の削除はできません (家計簿アプリでします)。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', maxLength: 64, description: '訂正する記録の ID (list_transactions の id)' },
          date: dateProperty('新しい日付 (YYYY-MM-DD)'),
          amount: amountProperty('新しい金額 (円)。1 以上の整数'),
          category: { type: 'string', maxLength: 100, description: '新しいカテゴリの名前 (list_entry_options にあるもの)' },
          paymentMethod: { type: 'string', maxLength: 100, description: '新しい支払い方法の名前 (list_entry_options にあるもの)' },
          memo: { type: 'string', maxLength: MAX_MEMO_LENGTH, description: '新しいメモ。空の文字列にするとメモを消します' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      annotations: OVERWRITING,
      async run(args) {
        const { id } = args;
        // ID はそのまま文書の場所になるので、別の場所を指せる文字 (/ や ..) を通さない
        if (typeof id !== 'string' || !/^[^/]{1,64}$/.test(id) || id === '.' || id === '..') {
          throw new ToolInputError('id に、list_transactions で調べた記録の ID を指定してください');
        }
        const date = readDate(args);
        const amount = readInteger(args, 'amount', 1, MAX_AMOUNT);
        const memo = readMemo(args);
        if ([date, amount, memo].every((value) => value === undefined) && isBlank(args.category) && isBlank(args.paymentMethod)) {
          throw new ToolInputError('date・amount・category・paymentMethod・memo のうち、変える項目を指定してください');
        }

        const [current, { categories, paymentMethods }] = await Promise.all([writer.getTransaction(id), writer.getEntryOptions()]);
        if (!current) {
          throw new ToolInputError('その ID の記録はありません。list_transactions で調べ直してください');
        }
        const { record, output: before } = current;

        const requested = {
          date,
          amount,
          categoryId: isBlank(args.category)
            ? undefined
            : findByName(categories.filter((c) => c.type === record.type), args, 'category', `${TYPE_LABEL[record.type]}のカテゴリ`).id,
          paymentMethodId: isBlank(args.paymentMethod)
            ? undefined
            : findByName(paymentMethods, args, 'paymentMethod', '支払い方法').id,
        };
        const changes = Object.fromEntries(
          Object.entries(requested).filter(([key, value]) => value !== undefined && value !== record[key]),
        );
        if (memo !== undefined && memo !== before.memo) changes.memo = memo || undefined;
        if (Object.keys(changes).length === 0) return { message: '今の内容と同じなので、変更しませんでした', transaction: before };

        // 明細に合わせて選んだ支払月は、利用日とカードの締め日から決まる月を基準にしている (TransactionFormPage)
        if (record.billingMonth && ('date' in changes || 'paymentMethodId' in changes)) {
          throw new ToolError(
            'この記録は、カードの支払月を明細に合わせて変えてあるので、日付と支払い方法はここでは変えられません。家計簿アプリで変えるよう利用者に伝えてください',
          );
        }
        return { before, after: await writer.updateTransaction(id, current, changes) };
      },
    },
  ];
}
