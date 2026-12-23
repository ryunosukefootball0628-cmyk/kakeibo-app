// 個人用の家計簿 (Cloud Firestore) の記録を読み書きする source。tools.js の source の形で返す。
//
// - サービスアカウントの鍵で、Firestore の REST API を使う。読むための鍵のロールは「Cloud Datastore
//   閲覧者」だけにして、書き込みの権限を持たせない (登録するときに scripts/muse-firestore.mjs が確かめる)
// - 書き込みには、別のサービスアカウントの鍵 (writerKey) を使う。渡されなければ、書き込む手段 (writer) を
//   持たない source になる。読むのには、書き込み用の鍵があるときも読むための鍵を使う
// - サービスアカウントにはセキュリティルールが効かない。書き込む値は tools.js が確かめ、ここでは
//   決まった項目だけを、アプリ (src/db/operations.ts) と同じ形で書く。書く形が firestore.rules に
//   合うことは tests/muse-connector-write.test.mjs で確かめる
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

/** 取引に書く項目を、Firestore の REST API の値に直す。undefined の項目は含めない */
function encodeFields(record) {
  return Object.fromEntries(
    Object.entries(record)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        key,
        typeof value === 'number' ? { integerValue: String(value) } : { stringValue: value },
      ]),
  );
}

const documentId = (name) => name.slice(name.lastIndexOf('/') + 1);

function statusHint(status, role) {
  if (status === 401 || status === 403) {
    return `。サービスアカウントに「${role}」のロールがあるか確かめてください`;
  }
  if (status === 404) return '。個人用のプロジェクトに Firestore があるか確かめてください';
  return '';
}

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
  let options; // { uid, categories, paymentMethods, expiresAt }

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

  const documentsName = () => `projects/${account.projectId}/databases/(default)/documents`;
  const documentsUrl = () => `https://firestore.googleapis.com/v1/${documentsName()}`;

  /** 読む要求を送る。allowMissing なら、文書が無い (404) ときに undefined を返す */
  async function request(url, { allowMissing = false, ...init } = {}) {
    const token = await getAccessToken();
    let response;
    try {
      response = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
    } catch {
      throw new ToolError('Google に接続できませんでした。しばらくしてからもう一度試してください');
    }
    if (allowMissing && response.status === 404) return undefined;
    // 応答の本文にはプロジェクトの情報が入ることがあるので、AI には状態の番号だけを伝える
    if (!response.ok) {
      throw new ToolError(
        `家計簿のデータを読めませんでした (Google の応答 ${response.status})${statusHint(response.status, 'Cloud Datastore 閲覧者')}`,
      );
    }
    return response.json();
  }

  /**
   * 記録 1 件の書き込みを送る。condition は書き込む条件で、合わなければ何も書かれない。
   * 届いたか分からないまま送り直すと二重に記録されるので、そのときは先に確かめるよう伝える。
   * 条件を URL で渡す PATCH は、エミュレーターが updateTime を正しく読まず試せないので、本文で渡す commit を使う
   */
  async function sendWrite({ uid, id, fields, updateMask, condition }) {
    const write = {
      update: { name: `${documentsName()}/users/${uid}/transactions/${id}`, fields: encodeFields(fields) },
      ...(updateMask ? { updateMask: { fieldPaths: updateMask } } : {}),
      currentDocument: condition,
    };
    const token = await getWriterToken();
    const unsure = '書き込めたか分かりません。もう一度書き込む前に、list_transactions で確かめてください';
    let response;
    try {
      response = await fetch(`${documentsUrl()}:commit?prettyPrint=false`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ writes: [write] }),
      });
    } catch {
      throw new ToolError(`Google との接続が途中で切れ、${unsure}`);
    }
    if (response.ok) return;
    if (response.status >= 500) throw new ToolError(`Google 側のエラー (応答 ${response.status}) で、${unsure}`);
    const body = await response.json().catch(() => undefined);
    if (response.status === 404 || body?.error?.status === 'FAILED_PRECONDITION') {
      throw new ToolError('読んでから書き込むまでの間に、その記録がほかで変更・削除されました。list_transactions で読み直してください');
    }
    throw new ToolError(
      `家計簿に書き込めませんでした (Google の応答 ${response.status})${statusHint(response.status, 'Cloud Datastore ユーザー')}`,
    );
  }

  async function listDocuments(path, fields) {
    const documents = [];
    let pageToken;
    do {
      const query = new URLSearchParams({ pageSize: '300', prettyPrint: 'false' });
      for (const fieldPath of fields) query.append('mask.fieldPaths', fieldPath);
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

  /** カテゴリと支払い方法を、アプリと同じ並び順で読む。fresh なら使い回さずに読み直す */
  async function readOptions(uid, { fresh = false } = {}) {
    if (!fresh && options && options.uid === uid && options.expiresAt > now().getTime()) return options;
    const user = `users/${encodeURIComponent(uid)}`;
    const [categories, paymentMethods] = await Promise.all([
      listDocuments(`${user}/categories`, ['name', 'type', 'sortOrder']),
      listDocuments(`${user}/paymentMethods`, ['name', 'kind', 'sortOrder']),
    ]);
    const inOrder = (documents) =>
      documents
        .map((d) => ({ ...decodeFields(d.fields), id: documentId(d.name) }))
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    options = {
      uid,
      categories: inOrder(categories),
      paymentMethods: inOrder(paymentMethods),
      expiresAt: now().getTime() + CACHE_TTL_MS,
    };
    return options;
  }

  const nameOf = (items, id) => items.find((item) => item.id === id)?.name ?? DELETED;

  /** 記録を、カテゴリと支払い方法を名前に直した、AI に見せる形にする */
  const toOutput = (id, t, { categories, paymentMethods }) => ({
    id,
    date: t.date,
    type: t.type,
    amount: t.amount,
    category: nameOf(categories, t.categoryId),
    paymentMethod: nameOf(paymentMethods, t.paymentMethodId),
    memo: typeof t.memo === 'string' ? t.memo : '',
  });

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
      .map((row) => ({ ...decodeFields(row.document.fields), id: documentId(row.document.name) }))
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
    const [names, rows] = await Promise.all([readOptions(uid), runQuery(uid, fromMonth, toMonth, ALL_FIELDS)]);
    return rows.map((t) => toOutput(t.id, t, names));
  }

  if (!writerKey) return { getTransactions };

  // ---------- 書き込み ----------

  /** 選べるカテゴリと支払い方法。直前にアプリで変えた分も反映されるよう、毎回読み直す */
  async function getEntryOptions() {
    setupWriter();
    const { categories, paymentMethods } = await readOptions(await getOwnerUid(), { fresh: true });
    return { categories, paymentMethods };
  }

  /** 記録を 1 件追加し、追加した記録を AI に見せる形で返す */
  async function addTransaction({ type, date, amount, categoryId, paymentMethodId, memo }) {
    setupWriter();
    const uid = await getOwnerUid();
    const names = await readOptions(uid);
    const id = crypto.randomUUID();
    const timestamp = now().toISOString();
    const record = { type, date, amount, categoryId, paymentMethodId, memo, createdAt: timestamp, updatedAt: timestamp };
    // 同じ ID の記録があれば (まず起こらないが) 上書きしない
    await sendWrite({ uid, id, fields: record, condition: { exists: false } });
    return toOutput(id, record, names);
  }

  /**
   * 記録を 1 件読む。無ければ undefined。
   * record は Firestore に入っている項目、updateTime は updateTransaction に渡す、読んだ時点の版
   */
  async function getTransaction(id) {
    setupWriter();
    const uid = await getOwnerUid();
    const document = await request(
      `${documentsUrl()}/users/${encodeURIComponent(uid)}/transactions/${encodeURIComponent(id)}?prettyPrint=false`,
      { allowMissing: true },
    );
    if (!document) return undefined;
    const record = decodeFields(document.fields);
    return { record, output: toOutput(id, record, await readOptions(uid)), updateTime: document.updateTime };
  }

  /**
   * getTransaction で読んだ記録の、changes にある項目だけを変える。値が undefined の項目は消す。
   * 読んでからほかで変更されていたら、書き込まずにエラーにする
   */
  async function updateTransaction(id, { record, updateTime }, changes) {
    setupWriter();
    const uid = await getOwnerUid();
    const fields = { ...changes, updatedAt: now().toISOString() };
    await sendWrite({ uid, id, fields, updateMask: Object.keys(fields), condition: { updateTime } });
    return toOutput(id, { ...record, ...fields }, await readOptions(uid));
  }

  return { getTransactions, writer: { getEntryOptions, addTransaction, getTransaction, updateTransaction } };
}
