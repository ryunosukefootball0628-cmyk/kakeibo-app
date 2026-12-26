import { useMemo, useState, type Ref } from 'react';
import { Link } from 'react-router-dom';
import type { PaymentMethod, Transaction } from '../../types';
import { dateLabel } from '../../utils/date';
import { formatYen } from '../../utils/money';
import type { TransactionFormState } from '../transactions/TransactionFormPage';

interface Props {
  name: string;
  color: string;
  /** その月の、このカテゴリの取引 (日付の新しい順) */
  transactions: Transaction[];
  /** その月の、このカテゴリと同じ種別 (支出か収入) の合計 */
  monthTotal: number;
  methodById: Map<string, PaymentMethod>;
  /** 日付から取引の編集を開いたとき、保存後に戻る画面 */
  returnTo: string;
  onClose: () => void;
  cardRef: Ref<HTMLElement>;
}

/**
 * カテゴリ別集計で選んだカテゴリの内訳。スマホでも金額まで横にはみ出さずに見えるよう、
 * 取引一覧の表 (TransactionTable) は使わず、支払い方法をメモの下に置いた 3 列の表にする
 */
export default function CategoryDetails({
  name,
  color,
  transactions,
  monthTotal,
  methodById,
  returnTo,
  onClose,
  cardRef,
}: Props) {
  const [order, setOrder] = useState<'date' | 'amount'>('date');

  // 並べ替えは安定なので、同じ金額の取引は日付の新しい順のまま
  const rows = useMemo(
    () =>
      order === 'date'
        ? transactions
        : [...transactions].sort((a, b) => b.amount - a.amount),
    [transactions, order],
  );
  const total = transactions.reduce((sum, t) => sum + t.amount, 0);

  return (
    <section ref={cardRef} className="card" aria-labelledby="category-details-title">
      <div className="spread" style={{ marginBottom: '0.5rem' }}>
        <h2 id="category-details-title" style={{ margin: 0 }}>
          <span className="swatch" style={{ background: color }} />
          {name}の内訳
        </h2>
        <button className="small" onClick={onClose}>
          閉じる
        </button>
      </div>

      {transactions.length === 0 ? (
        <p className="empty">この月の取引はありません。</p>
      ) : (
        <>
          <div className="row spread" style={{ marginBottom: '0.5rem' }}>
            <span>
              <strong>{formatYen(total)}</strong>
              <span className="muted">
                {' '}
                ・ {transactions.length}件 ・ 全体の
                {monthTotal > 0 ? Math.round((total / monthTotal) * 100) : 0}%
              </span>
            </span>
            {transactions.length > 1 && (
              <div className="type-toggle">
                <button
                  className="small"
                  aria-pressed={order === 'date'}
                  onClick={() => setOrder('date')}
                >
                  日付順
                </button>
                <button
                  className="small"
                  aria-pressed={order === 'amount'}
                  onClick={() => setOrder('amount')}
                >
                  金額順
                </button>
              </div>
            )}
          </div>
          <table>
            <thead>
              <tr>
                <th>日付</th>
                <th>内容</th>
                <th style={{ textAlign: 'right' }}>金額</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.id}>
                  <td>
                    <Link
                      to={`/transactions/${t.id}/edit`}
                      state={{ returnTo } satisfies TransactionFormState}
                    >
                      {dateLabel(t.date)}
                    </Link>
                  </td>
                  <td className="category-item">
                    {t.memo && <div>{t.memo}</div>}
                    <div className="muted">
                      {methodById.get(t.paymentMethodId)?.name ?? '(削除済み)'}
                    </div>
                  </td>
                  <td className="amount">{formatYen(t.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted" style={{ marginBottom: 0 }}>
            日付を押すと、その取引を編集できます。
          </p>
        </>
      )}
    </section>
  );
}
