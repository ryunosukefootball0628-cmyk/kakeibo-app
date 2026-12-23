// 利用者本人の権限で家計簿を読み書きする source。読み書きの中身は ../records.js にある。
import { ToolError } from '../mcp.js';
import { createRecordSource } from '../records.js';
import { SignInError } from './firebase-auth.js';

const FIRESTORE_EMULATOR = 'http://127.0.0.1:8080';
const REFRESH_MARGIN_MS = 60 * 1000;

const RECONNECT = '家計簿アプリの「AI 連携」で今のつながりを解除し、新しくつなぎ直すよう利用者に伝えてください';

const SIGN_IN_MESSAGES = {
  rejected: `この家計簿とのつながりが使えなくなっています。${RECONNECT}`,
  disabled: 'この家計簿のアカウントは、今は使えなくなっています',
  unavailable: 'Google に接続できませんでした。しばらくしてからもう一度試してください',
};

/**
 * @param {object} options
 * @param {object} options.connection connections.js の findByToken が返したもの
 * @param {string} options.token 合言葉
 * @param {{ idToken?: string, expiresAt?: number, cache: object }} options.session
 *   同じつながりの次の要求でも使い回すもの (本人の ID トークンと、カテゴリなどの名前)
 */
export function createUserSource({ connection, token, session, config, store, firebaseAuth, meter, fetch, now }) {
  let refreshing;

  async function refresh() {
    let result;
    try {
      const refreshToken = await connection.openRefreshToken();
      result = await firebaseAuth.refresh(refreshToken);
      if (result.uid !== connection.uid) throw new SignInError('rejected', 'different account');
      if (result.refreshToken !== refreshToken) {
        await store.replaceRefreshToken(connection, token, result.refreshToken);
      }
    } catch (e) {
      if (e instanceof SignInError) throw new ToolError(SIGN_IN_MESSAGES[e.reason]);
      throw e;
    }
    session.idToken = result.idToken;
    session.expiresAt = now().getTime() + result.expiresInSeconds * 1000;
    return result.idToken;
  }

  const access = {
    open() {},
    projectId: () => config.projectId,
    getUid: async () => connection.uid,
    // 読むのも書くのも、本人の同じ権限で行う。何ができるかは firestore.rules が決める
    async getToken() {
      if (session.idToken && session.expiresAt - REFRESH_MARGIN_MS > now().getTime()) return session.idToken;
      // カテゴリと記録などを同時に読むときに、何度も替えない
      refreshing ??= refresh();
      return refreshing;
    },
    hint(status) {
      if (status === 401 || status === 403) return `。続くときは、${RECONNECT}`;
      if (status === 429) return '。家計簿アプリ全体の、今日の利用上限に達した可能性があります。時間をおいてもう一度試してください';
      return '';
    },
  };

  return createRecordSource({
    access,
    canWrite: connection.canWrite,
    meter,
    cache: session.cache,
    origin: config.emulators ? FIRESTORE_EMULATOR : undefined,
    fetch,
    now,
  });
}
