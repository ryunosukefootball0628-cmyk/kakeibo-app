// つながり (だれの家計簿を、どの合言葉で、書き込みもできるか) を D1 に保存する。
// テーブルは migrations/ にある。合言葉とリフレッシュトークンは、そのままでは保存しない (tokens.js)
import { MAX_CONNECTIONS } from './limits.js';
import { createToken, hashToken, seal, unseal } from './tokens.js';

/** 最後に使った日時は、この間隔より細かくは書き直さない (D1 の書き込みを減らすため) */
const LAST_USED_INTERVAL_MS = 10 * 60 * 1000;

const sealContext = (id, uid) => `${id}:${uid}`;

/** アプリの画面に見せる形 */
const toPublic = (row) => ({
  id: row.id,
  name: row.name,
  canWrite: row.can_write === 1,
  createdAt: row.created_at,
  lastUsedAt: row.last_used_at,
});

/**
 * @param {D1Database} db
 * @param {{ now: () => Date }} options
 */
export function createConnectionStore(db, { now }) {
  return {
    /** つながりを作り、合言葉と一緒に返す。数の上限に達していたら undefined */
    async create({ uid, name, canWrite, refreshToken }) {
      const id = crypto.randomUUID();
      const token = createToken();
      const createdAt = now().toISOString();
      // 続けて押されても上限を超えないよう、数えるのと書くのを 1 つの文で行う
      const { meta } = await db
        .prepare(
          `INSERT INTO connections (id, uid, token_hash, name, can_write, sealed_refresh_token, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
           WHERE (SELECT COUNT(*) FROM connections WHERE uid = ?2) < ?8`,
        )
        .bind(
          id,
          uid,
          await hashToken(token),
          name,
          canWrite ? 1 : 0,
          await seal(token, sealContext(id, uid), refreshToken),
          createdAt,
          MAX_CONNECTIONS,
        )
        .run();
      if (meta.changes !== 1) return undefined;
      return { token, connection: { id, name, canWrite, createdAt, lastUsedAt: null } };
    },

    async list(uid) {
      const { results } = await db
        .prepare('SELECT id, name, can_write, created_at, last_used_at FROM connections WHERE uid = ?1 ORDER BY created_at')
        .bind(uid)
        .all();
      return results.map(toPublic);
    },

    /** 本人のつながりを 1 つ消す。無ければ (ほかの人のものなら) false */
    async remove(uid, id) {
      const { meta } = await db.prepare('DELETE FROM connections WHERE id = ?1 AND uid = ?2').bind(id, uid).run();
      return meta.changes === 1;
    },

    /** アカウントを消すときなどに、本人について保存したものをすべて消す */
    async removeAll(uid) {
      await db.batch([
        db.prepare('DELETE FROM connections WHERE uid = ?1').bind(uid),
        db.prepare('DELETE FROM daily_usage WHERE uid = ?1').bind(uid),
      ]);
    },

    /** 合言葉のつながりと、day に AI から読み書きした件数を返す。無ければ undefined */
    async findByToken(token, day) {
      const row = await db
        .prepare(
          `SELECT c.id, c.uid, c.can_write, c.sealed_refresh_token, c.last_used_at, u.reads, u.writes
           FROM connections c LEFT JOIN daily_usage u ON u.uid = c.uid AND u.day = ?2
           WHERE c.token_hash = ?1`,
        )
        .bind(await hashToken(token), day)
        .first();
      if (!row) return undefined;
      return {
        id: row.id,
        uid: row.uid,
        canWrite: row.can_write === 1,
        lastUsedAt: row.last_used_at,
        usage: { reads: row.reads ?? 0, writes: row.writes ?? 0 },
        openRefreshToken: () => unseal(token, sealContext(row.id, row.uid), row.sealed_refresh_token),
      };
    },

    /** Google が新しいリフレッシュトークンを返したときに、保存し直す */
    async replaceRefreshToken({ id, uid }, token, refreshToken) {
      await db
        .prepare('UPDATE connections SET sealed_refresh_token = ?2 WHERE id = ?1')
        .bind(id, await seal(token, sealContext(id, uid), refreshToken))
        .run();
    },

    /** 使った日時と、読み書きした件数を残す */
    async recordUse({ id, uid, lastUsedAt }, day, { reads, writes }) {
      const statements = [];
      if (!lastUsedAt || now().getTime() - Date.parse(lastUsedAt) >= LAST_USED_INTERVAL_MS) {
        statements.push(
          db.prepare('UPDATE connections SET last_used_at = ?2 WHERE id = ?1').bind(id, now().toISOString()),
        );
      }
      if (reads > 0 || writes > 0) {
        statements.push(
          db
            .prepare(
              `INSERT INTO daily_usage (uid, day, reads, writes) VALUES (?1, ?2, ?3, ?4)
               ON CONFLICT (uid) DO UPDATE SET
                 reads = excluded.reads + CASE WHEN day = excluded.day THEN reads ELSE 0 END,
                 writes = excluded.writes + CASE WHEN day = excluded.day THEN writes ELSE 0 END,
                 day = excluded.day`,
            )
            .bind(uid, day, reads, writes),
        );
      }
      if (statements.length > 0) await db.batch(statements);
    },
  };
}
