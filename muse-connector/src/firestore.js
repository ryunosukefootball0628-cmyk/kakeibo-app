// 個人用の家計簿 (Cloud Firestore) の記録を読み書きする source。読み書きの中身は records.js にある。
//
// - サービスアカウントの鍵で、Firestore の REST API を使う。読むための鍵のロールは「Cloud Datastore
//   閲覧者」だけにして、書き込みの権限を持たせない (登録するときに scripts/muse-firestore.mjs が確かめる)
// - 書き込みには、別のサービスアカウントの鍵 (writerKey) を使う。渡されなければ、書き込む手段 (writer) を
//   持たない source になる。読むのには、書き込み用の鍵があるときも読むための鍵を使う
// - サービスアカウントにはセキュリティルールが効かないので、ほかの利用者の記録がある本番のプロジェクトには
//   使わない。一般用のサーバー (general/) は、利用者本人の権限で読み書きする
// - 個人用のプロジェクトはルールで決めた 1 つのアカウントしか書き込めないので、users にある 1 件を
//   そのアカウントとみなす (0 件・2 件以上なら読まない)
import { createAccessTokenProvider, parseServiceAccount } from './google-auth.js';
import { ToolError } from './mcp.js';
import { CACHE_TTL_MS, createRecordSource, documentId } from './records.js';

/**
 * @param {string} serviceAccountJson 読むためのサービスアカウントの鍵 (JSON の文字列)
 * @param {{ writerKey?: string, fetch?: typeof fetch, now?: () => Date }} [options]
 *   writerKey は書き込むためのサービスアカウントの鍵 (JSON の文字列)
 */
export function createFirestoreSource(
  serviceAccountJson,
  { writerKey, fetch = (...args) => globalThis.fetch(...args), now = () => new Date() } = {},
) {
  let account;
  let getAccessToken;
  let getWriterToken;
  let owner; // { uid, expiresAt }

  // 鍵の誤りは、ツールを呼んだときに AI へ伝わるよう、ここで初めて読む
  function setup() {
    if (account) return;
    const parsed = parseServiceAccount(serviceAccountJson);
    getAccessToken = createAccessTokenProvider(parsed, { fetch, now });
    account = parsed;
  }

  function setupWriter() {
    setup();
    if (getWriterToken) return;
    const setting = 'FIREBASE_WRITER_SERVICE_ACCOUNT';
    const parsed = parseServiceAccount(writerKey, setting);
    if (parsed.projectId !== account.projectId) {
      throw new ToolError(`サーバーの設定 ${setting} が、読んでいる家計簿とは別のプロジェクトの鍵です`);
    }
    getWriterToken = createAccessTokenProvider(parsed, { fetch, now, setting });
  }

  const access = {
    open: ({ write }) => (write ? setupWriter() : setup()),
    projectId: () => account.projectId,
    getToken: ({ write }) => (write ? getWriterToken() : getAccessToken()),

    async getUid({ request, documentsUrl }) {
      if (owner && owner.expiresAt > now().getTime()) return owner.uid;
      // 中身は要らないので、小さい createdAt だけを読む
      const query = new URLSearchParams({ pageSize: '2', prettyPrint: 'false', 'mask.fieldPaths': 'createdAt' });
      const page = await request(`${documentsUrl()}/users?${query}`);
      const users = page.documents ?? [];
      if (users.length === 0) {
        throw new ToolError('家計簿にアカウントのデータがありません。個人用の家計簿に一度ログインしてください');
      }
      if (users.length > 1 || page.nextPageToken) {
        throw new ToolError('家計簿に複数のアカウントのデータがあり、どれを読むか決められません');
      }
      owner = { uid: documentId(users[0].name), expiresAt: now().getTime() + CACHE_TTL_MS };
      return owner.uid;
    },

    hint(status, { write }) {
      if (status === 401 || status === 403) {
        const role = write ? 'Cloud Datastore ユーザー' : 'Cloud Datastore 閲覧者';
        return `。サービスアカウントに「${role}」のロールがあるか確かめてください`;
      }
      if (status === 404) return '。個人用のプロジェクトに Firestore があるか確かめてください';
      return '';
    },
  };

  return createRecordSource({ access, canWrite: Boolean(writerKey), fetch, now });
}
