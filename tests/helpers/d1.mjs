// Cloudflare D1 の代わりに、Node.js の SQLite をメモリ上で使う (D1 の中身も SQLite)。
// テーブルは、公開するときと同じ muse-connector/migrations/ から作る
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS = new URL('../../muse-connector/migrations/', import.meta.url);

export function createTestD1() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).sort()) sqlite.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));

  let queries = 0;
  const prepare = (sql, values = []) => {
    const execute = (method) => {
      queries += 1;
      return sqlite.prepare(sql)[method](...values);
    };
    return {
      bind: (...next) => prepare(sql, next),
      first: async () => execute('get') ?? null,
      all: async () => ({ results: execute('all') }),
      run: async () => ({ meta: { changes: Number(execute('run').changes) } }),
    };
  };
  return {
    db: { prepare, batch: (statements) => Promise.all(statements.map((statement) => statement.run())) },
    /** 保存されている中身を、そのまま見る */
    rows: (table) => sqlite.prepare(`SELECT * FROM ${table}`).all(),
    queryCount: () => queries,
  };
}
