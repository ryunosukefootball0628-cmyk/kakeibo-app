// 個人用の家計簿 (Cloud Firestore) から記録を読む source。tools.js の source の形で返す。
//
// - サービスアカウントの鍵で、Firestore の REST API を読む。サービスアカウントにはセキュリティルールが
//   効かないので、ロールは「Cloud Datastore 閲覧者」だけにして、書き込みの権限を持たせない
//   (登録するときに scripts/muse-firestore.mjs が確かめる)
// - 家計簿のデータは users/{uid} の下にある。個人用のプロジェクトはルールで決めた 1 つのアカウント
//   しか書き込めないので、users にある 1 件をそのアカウントとみなす (0 件・2 件以上なら読まない)
// - カテゴリと支払い方法は、ID を名前に直して返す。名前は 5 分間使い回す
// - 月への振り分けは、アプリの月の画面と同じく記録の日付 (date) で行う。カードの支払月は見ない
import { createAccessTokenProvider, parseServiceAccount } from './google-auth.js';
import { ToolError } from './mcp.js';
import { addMonths } from './months.js';

const CACHE_TTL_MS = 5 * 60 * 1000;
const ALL_FIELDS = ['date', 'type', 'amount', 'categoryId', 'paymentMethodId', 'memo'];
const AMOUNT_FIELDS = ['date', 'type', 'amount'];
/** アプリで、削除したカテゴリ・支払い方法の記録に出す名前 */
const DELETED = '(削除済み)';

/** Firestore の REST API の値 ({ stringValue: ... } など) を、ふつうの値に直す */
export function decodeValue(value) {
  if (typeof value !== 'object' || value === null) return undefined;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('booleanValue' in value) return value.booleanValue;
  if ('nullValue' in value) return null;
  if ('timestampValue' in value) return value.timestampValue;
  if ('arrayValue' in value) return (value.arrayValue.values ?? []).map(decodeValue);
  if ('mapValue' in value) return decodeFields(value.mapValue.fields);
  return undefined;
}

export function decodeFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeValue(value)]));
}

const documentId = (name) => name.slice(name.lastIndexOf('/') + 1);

function statusHint(status) {
  if (status === 401 || status === 403) {
    return '。サービスアカウントに「Cloud Datastore 閲覧者」のロールがあるか確かめてください';
  }
  if (status === 404) return '。個人用のプロジェクトに Firestore があるか確かめてください';
  return '';
}

/**
 * @param {string} serviceAccountJson サービスアカウントの鍵 (JSON の文字列)
 * @param {{ fetch?: typeof fetch, now?: () => Date }} [options]
 */
export function createFirestoreSource(
  serviceAccountJson,
  { fetch = (...args) => globalThis.fetch(...args), now = () => new Date() } = {},
) {
  let account;
  let getAccessToken;
  let owner; // { uid, expiresAt }
  let names; // { uid, categories, paymentMethods, expiresAt }

  // 鍵の誤りは、ツールを呼んだときに AI へ伝わるよう、ここで初めて読む
  function setup() {
    if (account) return;
    const parsed = parseServiceAccount(serviceAccountJson);
    getAccessToken = createAccessTokenProvider(parsed, { fetch, now });
    account = parsed;
  }

  const documentsUrl = () =>
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/databases/(default)/documents`;

  async function request(url, init = {}) {
    const token = await getAccessToken();
    let response;
    try {
      response = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
    } catch {
      throw new ToolError('Google に接続できませんでした。しばらくしてからもう一度試してください');
    }
    // 応答の本文にはプロジェクトの情報が入ることがあるので、AI には状態の番号だけを伝える
    if (!response.ok) {
      throw new ToolError(`家計簿のデータを読めませんでした (Google の応答 ${response.status})${statusHint(response.status)}`);
    }
    return response.json();
  }

  async function listDocuments(path, params) {
    const documents = [];
    let pageToken;
    do {
      const query = new URLSearchParams({ pageSize: '300', prettyPrint: 'false', ...params });
      if (pageToken) query.set('pageToken', pageToken);
      const page = await request(`${documentsUrl()}/${path}?${query}`);
      documents.push(...(page.documents ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return documents;
  }

  async function getOwnerUid() {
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
  }

  async function getNames(uid) {
    if (names && names.uid === uid && names.expiresAt > now().getTime()) return names;
    const user = `users/${encodeURIComponent(uid)}`;
    const [categories, paymentMethods] = await Promise.all([
      listDocuments(`${user}/categories`, { 'mask.fieldPaths': 'name' }),
      listDocuments(`${user}/paymentMethods`, { 'mask.fieldPaths': 'name' }),
    ]);
    const byId = (documents) => new Map(documents.map((d) => [documentId(d.name), decodeFields(d.fields).name]));
    names = {
      uid,
      categories: byId(categories),
      paymentMethods: byId(paymentMethods),
      expiresAt: now().getTime() + CACHE_TTL_MS,
    };
    return names;
  }

  async function runQuery(uid, fromMonth, toMonth, fields) {
    const dateFilter = (op, date) => ({
      fieldFilter: { field: { fieldPath: 'date' }, op, value: { stringValue: date } },
    });
    const query = {
      structuredQuery: {
        select: { fields: fields.map((fieldPath) => ({ fieldPath })) },
        from: [{ collectionId: 'transactions' }],
        where: {
          compositeFilter: {
            op: 'AND',
            filters: [
              dateFilter('GREATER_THAN_OR_EQUAL', `${fromMonth}-01`),
              dateFilter('LESS_THAN', `${addMonths(toMonth, 1)}-01`),
            ],
          },
        },
        orderBy: [{ field: { fieldPath: 'date' }, direction: 'ASCENDING' }],
      },
    };
    const rows = await request(`${documentsUrl()}/users/${encodeURIComponent(uid)}:runQuery?prettyPrint=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(query),
    });
    return (Array.isArray(rows) ? rows : [])
      .filter((row) => row.document)
      .map((row) => decodeFields(row.document.fields))
      .filter(
        (t) =>
          typeof t.date === 'string' && (t.type === 'income' || t.type === 'expense') && Number.isFinite(t.amount),
      );
  }

  /**
   * fromMonth から toMonth まで (どちらも含む) の記録を、日付の古い順に返す。
   * amountsOnly なら、合計を出すための日付・収入か支出か・金額だけを読む (読む量を減らすため)
   */
  async function getTransactions(fromMonth, toMonth, { amountsOnly = false } = {}) {
    setup();
    const uid = await getOwnerUid();
    if (amountsOnly) {
      const rows = await runQuery(uid, fromMonth, toMonth, AMOUNT_FIELDS);
      return rows.map(({ date, type, amount }) => ({ date, type, amount }));
    }
    const [{ categories, paymentMethods }, rows] = await Promise.all([
      getNames(uid),
      runQuery(uid, fromMonth, toMonth, ALL_FIELDS),
    ]);
    return rows.map((t) => ({
      date: t.date,
      type: t.type,
      amount: t.amount,
      category: categories.get(t.categoryId) ?? DELETED,
      paymentMethod: paymentMethods.get(t.paymentMethodId) ?? DELETED,
      memo: typeof t.memo === 'string' ? t.memo : '',
    }));
  }

  return { getTransactions };
}
