import { useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { axisTick, tooltipStyle } from '../../components/chartTheme';
import MonthSelector from '../../components/MonthSelector';
import {
  useCategories,
  useLookup,
  usePaymentMethods,
  useTransactionsResult,
} from '../../hooks/useData';
import type { TransactionType } from '../../types';
import {
  addMonths,
  monthRange,
  recentYearMonths,
  yearMonthOrCurrent,
} from '../../utils/date';
import { formatYen } from '../../utils/money';
import CategoryDetails from './CategoryDetails';

const TREND_MONTHS = 6;

/** 画面の表示状態を表す URL のクエリ */
function reportQuery(month: string, type: TransactionType, categoryId?: string) {
  return new URLSearchParams({ month, type, ...(categoryId && { category: categoryId }) });
}

export default function CategoryReportPage() {
  // 内訳から取引を編集して戻ったときに同じ内訳を開けるよう、表示状態は URL に持たせる
  const [searchParams, setSearchParams] = useSearchParams();
  const yearMonth = yearMonthOrCurrent(searchParams.get('month'));
  const type: TransactionType = searchParams.get('type') === 'income' ? 'income' : 'expense';
  const categoryParam = searchParams.get('category');
  const categories = useCategories();
  const categoryById = useLookup(categories);
  const methodById = useLookup(usePaymentMethods());

  const range = useMemo(
    () => ({
      start: monthRange(addMonths(yearMonth, -(TREND_MONTHS - 1))).start,
      end: monthRange(yearMonth).end,
    }),
    [yearMonth],
  );
  const { items: transactions, loading } = useTransactionsResult(range);

  const monthTransactions = useMemo(
    () => transactions.filter((t) => t.date.startsWith(yearMonth) && t.type === type),
    [transactions, yearMonth, type],
  );

  const total = monthTransactions.reduce((sum, t) => sum + t.amount, 0);

  const breakdown = useMemo(() => {
    const totals = new Map<string, number>();
    for (const t of monthTransactions) {
      totals.set(t.categoryId, (totals.get(t.categoryId) ?? 0) + t.amount);
    }
    return [...totals.entries()]
      .map(([categoryId, value]) => ({
        categoryId,
        name: categoryById.get(categoryId)?.name ?? '(削除済み)',
        color: categoryById.get(categoryId)?.color ?? '#8a8a85',
        value,
      }))
      .sort((a, b) => b.value - a.value);
  }, [monthTransactions, categoryById]);

  const trend = useMemo(
    () =>
      recentYearMonths(yearMonth, TREND_MONTHS).map((ym) => {
        const inMonth = transactions.filter((t) => t.date.startsWith(ym));
        return {
          month: `${Number(ym.slice(5, 7))}月`,
          収入: inMonth
            .filter((t) => t.type === 'income')
            .reduce((sum, t) => sum + t.amount, 0),
          支出: inMonth
            .filter((t) => t.type === 'expense')
            .reduce((sum, t) => sum + t.amount, 0),
        };
      }),
    [transactions, yearMonth],
  );

  // 月を切り替えてもカテゴリは選んだままにし、その月に取引が無ければ「ありません」と出す
  const selected = useMemo(() => {
    if (!categoryParam) return undefined;
    const row = breakdown.find((r) => r.categoryId === categoryParam);
    if (row) return row;
    const category = categoryById.get(categoryParam);
    return category?.type === type
      ? { categoryId: category.id, name: category.name, color: category.color }
      : undefined;
  }, [categoryParam, breakdown, categoryById, type]);
  const selectedId = selected?.categoryId;
  const selectedTransactions = useMemo(
    () => monthTransactions.filter((t) => t.categoryId === selectedId),
    [monthTransactions, selectedId],
  );

  const show = (month: string, nextType: TransactionType, categoryId?: string) => {
    // 切り替えるたびに履歴が積まれると「戻る」で画面を抜けにくいため置き換える
    setSearchParams(reportQuery(month, nextType, categoryId), { replace: true });
  };

  // 内訳は一覧の下に開くので、表でカテゴリを選んだときと編集から戻ったときは見える位置まで動かす。
  // 構成比 (円グラフと凡例) と月の切り替えでは、続けて押して見比べられるように動かさない
  const details = useRef<HTMLElement>(null);
  const scrollToDetails = useRef(categoryParam !== null);
  useEffect(() => {
    if (!scrollToDetails.current || loading || !details.current) return;
    scrollToDetails.current = false;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    details.current.scrollIntoView({
      block: 'nearest',
      behavior: reduceMotion ? 'auto' : 'smooth',
    });
  }, [selectedId, loading]);

  /** もう一度押したら閉じる。scroll は、開いた内訳が見える位置まで画面を動かすか */
  const toggleCategory = (categoryId: string, scroll: boolean) => {
    const opens = categoryId !== selectedId;
    scrollToDetails.current = opens && scroll;
    show(yearMonth, type, opens ? categoryId : undefined);
  };

  return (
    <>
      <h1>カテゴリ別集計</h1>
      <MonthSelector value={yearMonth} onChange={(ym) => show(ym, type, selectedId)} />

      <div className="card">
        <div className="spread">
          <div className="type-toggle" style={{ maxWidth: '12rem' }}>
            <button
              aria-pressed={type === 'expense'}
              onClick={() => show(yearMonth, 'expense')}
            >
              支出
            </button>
            <button
              aria-pressed={type === 'income'}
              onClick={() => show(yearMonth, 'income')}
            >
              収入
            </button>
          </div>
          <div>
            <span className="stat-label">合計 </span>
            <strong className={type === 'income' ? 'income' : 'expense'}>
              {formatYen(total)}
            </strong>
          </div>
        </div>
      </div>

      {breakdown.length === 0 ? (
        <div className="card">
          <p className="empty">この月のデータがありません。</p>
        </div>
      ) : (
        <div className="grid">
          <div className="card">
            <h2>構成比</h2>
            <div className="chart-box">
              <ResponsiveContainer>
                <PieChart>
                  <Pie
                    data={breakdown}
                    dataKey="value"
                    nameKey="name"
                    innerRadius="45%"
                    outerRadius="75%"
                    paddingAngle={2}
                    cursor="pointer"
                    onClick={(_, index) => toggleCategory(breakdown[index].categoryId, false)}
                  >
                    {breakdown.map((entry) => (
                      <Cell
                        key={entry.categoryId}
                        fill={entry.color}
                        fillOpacity={selectedId && selectedId !== entry.categoryId ? 0.35 : 1}
                        stroke="var(--surface)"
                      />
                    ))}
                  </Pie>
                  <Tooltip
                    contentStyle={tooltipStyle}
                    formatter={(value) => formatYen(Number(value))}
                  />
                  <Legend
                    wrapperStyle={{ fontSize: 12, cursor: 'pointer' }}
                    onClick={(_, index) => toggleCategory(breakdown[index].categoryId, false)}
                  />
                </PieChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="card">
            <h2>内訳</h2>
            <p className="muted">カテゴリを押すと、この月の取引を下に表示します。</p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>カテゴリ</th>
                    <th style={{ textAlign: 'right' }}>金額</th>
                    <th style={{ textAlign: 'right' }}>割合</th>
                  </tr>
                </thead>
                <tbody>
                  {breakdown.map((row) => (
                    // 行のどこを押しても開く。キーボードでは中のボタンから操作する
                    <tr
                      key={row.categoryId}
                      className={`category-row${row.categoryId === selectedId ? ' selected' : ''}`}
                      onClick={() => toggleCategory(row.categoryId, true)}
                    >
                      <td>
                        <span className="swatch" style={{ background: row.color }} />
                        <button
                          type="button"
                          className="category-button"
                          aria-expanded={row.categoryId === selectedId}
                        >
                          {row.name}
                        </button>
                      </td>
                      <td className="amount">{formatYen(row.value)}</td>
                      <td className="amount muted">
                        {total > 0 ? Math.round((row.value / total) * 100) : 0}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {selected && (
        <CategoryDetails
          cardRef={details}
          name={selected.name}
          color={selected.color}
          transactions={selectedTransactions}
          monthTotal={total}
          methodById={methodById}
          returnTo={`/reports/category?${reportQuery(yearMonth, type, selectedId)}`}
          onClose={() => show(yearMonth, type)}
        />
      )}

      <div className="card">
        <h2>月別推移（直近{TREND_MONTHS}ヶ月）</h2>
        <div className="chart-box">
          <ResponsiveContainer>
            <BarChart data={trend}>
              <CartesianGrid stroke="var(--border)" vertical={false} />
              <XAxis dataKey="month" tick={axisTick} stroke="var(--border)" />
              <YAxis
                tick={axisTick}
                stroke="var(--border)"
                width={70}
                tickFormatter={(value) => `${Math.round(Number(value) / 1000)}k`}
              />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(value) => formatYen(Number(value))}
              />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey="収入" fill="var(--income)" radius={[3, 3, 0, 0]} />
              <Bar dataKey="支出" fill="var(--expense)" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </>
  );
}
