// Firebase Authentication に、利用者本人であることを確かめる・本人の ID トークンをもらう。
//
// 一般用のサーバーは、だれの記録でも読める管理者の鍵 (サービスアカウント) を持たない。利用者がアプリの
// 「AI 連携」で渡したリフレッシュトークンを、そのつど本人の ID トークン (1 時間で切れる) に替えて使う。
// ID トークンでの読み書きには firestore.rules が効くので、ほかの人の記録には届かない。
// ID トークンの署名は自分では確かめず、Google に問い合わせる (使えなくなったアカウントもそこで断られる)。
const IDENTITY_TOOLKIT = 'identitytoolkit.googleapis.com';
const SECURE_TOKEN = 'securetoken.googleapis.com';
const AUTH_EMULATOR = 'http://127.0.0.1:9099';

/** そのログインはもう使えないことを表す、Firebase Authentication のエラー */
const REJECTED = new Set([
  'TOKEN_EXPIRED',
  'USER_NOT_FOUND',
  'INVALID_REFRESH_TOKEN',
  'INVALID_ID_TOKEN',
  'MISSING_REFRESH_TOKEN',
  'MISSING_ID_TOKEN',
]);

export class SignInError extends Error {
  /** @param {'rejected' | 'disabled' | 'unavailable'} reason もう使えない・止められている・確かめられなかった */
  constructor(reason, detail = '') {
    super(`sign-in ${reason}${detail ? ` (${detail})` : ''}`);
    this.reason = reason;
  }
}

/** ID トークンの中身を読む。署名は確かめないので、Google から受け取った・確かめてもらったものにだけ使う */
function readClaims(idToken) {
  try {
    const payload = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0))));
  } catch {
    throw new SignInError('rejected', 'malformed token');
  }
}

/**
 * @param {object} options
 * @param {string} options.projectId
 * @param {string} options.apiKey アプリに配信しているのと同じ、公開してよい API キー
 * @param {string} options.appOrigin API キーにウェブサイトの制限があっても使えるよう、アプリのアドレスを名乗る
 * @param {boolean} [options.emulators]
 * @param {typeof fetch} options.fetch
 */
export function createFirebaseAuth({ projectId, apiKey, appOrigin, emulators = false, fetch }) {
  async function post(host, path, body, contentType) {
    const base = emulators ? `${AUTH_EMULATOR}/${host}` : `https://${host}`;
    let response;
    try {
      response = await fetch(`${base}${path}?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': contentType, Referer: `${appOrigin}/` },
        body,
      });
    } catch {
      throw new SignInError('unavailable', 'network');
    }
    const result = await response.json().catch(() => undefined);
    if (response.ok && result) return result;
    const code = /^[A-Z_]+/.exec(String(result?.error?.message ?? ''))?.[0];
    if (code === 'USER_DISABLED') throw new SignInError('disabled');
    if (REJECTED.has(code)) throw new SignInError('rejected', code);
    // API キーの制限や無料枠の超過など、利用者のログインとは関係のない失敗
    throw new SignInError('unavailable', String(response.status));
  }

  /** このアプリに Google でログインした、本人のトークンか */
  function assertOwnToken(idToken, uid) {
    const claims = readClaims(idToken);
    const valid =
      typeof uid === 'string' &&
      uid !== '' &&
      claims.sub === uid &&
      claims.aud === projectId &&
      claims.firebase?.sign_in_provider === 'google.com';
    if (!valid) throw new SignInError('rejected', 'unexpected token');
  }

  return {
    /** アプリから届いた ID トークンを Google に確かめてもらい、uid を返す */
    async verifyIdToken(idToken) {
      const result = await post(IDENTITY_TOOLKIT, '/v1/accounts:lookup', JSON.stringify({ idToken }), 'application/json');
      const uid = result.users?.[0]?.localId;
      assertOwnToken(idToken, uid);
      return uid;
    },

    /**
     * リフレッシュトークンを、本人の ID トークンに替える。
     * refreshToken は新しいものに変わることがあるので、違っていたら保存し直す
     */
    async refresh(refreshToken) {
      const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString();
      const result = await post(SECURE_TOKEN, '/v1/token', body, 'application/x-www-form-urlencoded');
      if (typeof result.id_token !== 'string') throw new SignInError('unavailable', 'no token');
      assertOwnToken(result.id_token, result.user_id);
      return {
        uid: result.user_id,
        idToken: result.id_token,
        refreshToken: typeof result.refresh_token === 'string' ? result.refresh_token : refreshToken,
        expiresInSeconds: Number(result.expires_in) > 0 ? Number(result.expires_in) : 3600,
      };
    },
  };
}
