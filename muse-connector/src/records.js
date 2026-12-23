// 家計簿 (Cloud Firestore) の記録を読み書きする source。tools.js の source の形で返す。
// 個人用のサーバー (firestore.js) と一般用のサーバー (general/) の両方が使う。だれの家計簿を、だれの権限で
// 読み書きするかは access で受け取り、ここでは決めない。
//
// - 書き込む値は tools.js が確かめ、ここでは決まった項目だけを、アプリ (src/db/operations.ts) と同じ形で
//   書く。書く形が firestore.rules に合うことは tests/muse-connector-write.test.mjs で確かめる
// - 家計簿のデータは users/{uid} の下にある
// - カテゴリと支払い方法は、ID を名前に直して返す。名前は 5 分間使い回す
// - 月への振り分けは、アプリの月の画面と同じく記録の日付 (date) で行う。カードの支払月は見ない
import { ToolError } from './mcp.js';
import { addDays, addMonths } from './months.js';

export const FIRESTORE_ORIGIN = 'https://firestore.googleapis.com';
export const CACHE_TTL_MS = 5 * 60 * 1000;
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

export const documentId = (name) => name.slice(name.lastIndexOf('/') + 1);

/** 読み書きの回数を数えず、上限も設けない (個人用) */
const UNMETERED = { checkReads: () => Infinity, addReads() {}, spendWrite() {} };

/**
 * @param {object} options
 * @param {object} options.access だれの家計簿を、だれの権限で使うか
 *   - open({ write }): 使う前に毎回呼ぶ。設定の誤りがあれば、ここで ToolError にする
 *   - projectId(): Firebase のプロジェクト ID (open のあとに呼ぶ)
 *   - getToken({ write }): Authorization に付けるトークン
 *   - getUid({ request, documentsUrl }): 家計簿の持ち主の uid
 *   - hint(status, { write }): Google に断られたときに、エラーの文の後ろに添える文 ('' でもよい)
 * @param {boolean} [options.canWrite] false なら、書き込む手段 (writer) を持たない source にする
 * @param {object} [options.meter] 読み書きの回数を数え、上限で止めるもの
 *   - checkReads(): 読む前に呼ぶ。あと何件読めるかを返し、残っていなければ ToolError にする
 *   - addReads(count): 読んだ件数を足す
 *   - spendWrite(): 書く前に呼ぶ。1 件と数え、上限に達していれば ToolError にする
 * @param {{ options?: object }} [options.cache] カテゴリなどの名前を使い回す入れ物。source を作り直しても残すときに渡す
 * @param {string} [options.origin] Firestore の代わりにエミュレーターを使うときのアドレス
 * @param {typeof fetch} [options.fetch]
 * @param {() => Date} [options.now]
 */
export function createRecordSource({
  access,
  canWrite = false,
  meter = UNMETERED,
  cache = {},
  origin = FIRESTORE_ORIGIN,
  fetch = (...args) => globalThis.fetch(...args),
  now = () => new Date(),
}) {
  const documentsName = () => `projects/${access.projectId()}/databases/(default)/documents`;
  const documentsUrl = () => `${origin}/v1/${documentsName()}`;
  const getUid = () => access.getUid({ request, documentsUrl });

  /** 読む要求を送る。allowMissing なら、文書が無い (404) ときに undefined を返す */
  async function request(url, { allowMissing = false, ...init } = {}) {
    const token = await access.getToken({ write: false });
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
        `家計簿のデータを読めませんでした (Google の応答 ${response.status})${access.hint(response.status, { write: false })}`,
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
    const token = await access.getToken({ write: true });
    meter.spendWrite();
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
      `家計簿に書き込めませんでした (Google の応答 ${response.status})${access.hint(response.status, { write: true })}`,
    );
  }

  async function listDocuments(path, fields) {
    const documents = [];
    let pageToken;
    do {
      meter.checkReads();
      const query = new URLSearchParams({ pageSize: '300', prettyPrint: 'false' });
      for (const fieldPath of fields) query.append('mask.fieldPaths', fieldPath);
      if (pageToken) query.set('pageToken', pageToken);
      const page = await request(`${documentsUrl()}/${path}?${query}`);
      meter.addReads(page.documents?.length ?? 0);
      documents.push(...(page.documents ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return documents;
  }

  /** カテゴリと支払い方法を、アプリと同じ並び順で読む。fresh なら使い回さずに読み直す */
  async function readOptions(uid, { fresh = false } = {}) {
    const cached = cache.options;
    if (!fresh && cached && cached.uid === uid && cached.expiresAt > now().getTime()) return cached;
    const user = `users/${encodeURIComponent(uid)}`;
    const [categories, paymentMethods] = await Promise.all([
      listDocuments(`${user}/categories`, ['name', 'type', 'sortOrder']),
      listDocuments(`${user}/paymentMethods`, ['name', 'kind', 'sortOrder']),
    ]);
    const inOrder = (documents) =>
      documents
        .map((d) => ({ ...decodeFields(d.fields), id: documentId(d.name) }))
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    cache.options = {
      uid,
      categories: inOrder(categories),
      paymentMethods: inOrder(paymentMethods),
      expiresAt: now().getTime() + CACHE_TTL_MS,
    };
    return cache.options;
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

  /** fromDate 以降、endDate より前の記録を読む */
  async function runQuery(uid, fromDate, endDate, fields) {
    const dateFilter = (op, date) => ({
      fieldFilter: { field: { fieldPath: 'date' }, op, value: { stringValue: date } },
    });
    const readsLeft = meter.checkReads();
    const query = {
      structuredQuery: {
        select: { fields: fields.map((fieldPath) => ({ fieldPath })) },
        from: [{ collectionId: 'transactions' }],
        where: {
          compositeFilter: {
            op: 'AND',
            filters: [dateFilter('GREATER_THAN_OR_EQUAL', fromDate), dateFilter('LESS_THAN', endDate)],
          },
        },
        orderBy: [{ field: { fieldPath: 'date' }, direction: 'ASCENDING' }],
        // 残りより 1 件だけ多く読み、足りたかどうかを見分ける
        ...(Number.isFinite(readsLeft) ? { limit: readsLeft + 1 } : {}),
      },
    };
    const rows = await request(`${documentsUrl()}/users/${encodeURIComponent(uid)}:runQuery?prettyPrint=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(query),
    });
    const found = (Array.isArray(rows) ? rows : []).filter((row) => row.document);
    meter.addReads(found.length);
    // 途中までの記録で、足りない合計を答えない
    if (found.length > readsLeft) {
      throw new ToolError('記録が多く、今日 AI から読める件数の残りでは読み切れません。期間を短くするか、明日もう一度試してください');
    }
    return found
      .map((row) => ({ ...decodeFields(row.document.fields), id: documentId(row.document.name) }))
      .filter(
        (t) =>
          typeof t.date === 'string' && (t.type === 'income' || t.type === 'expense') && Number.isFinite(t.amount),
      );
  }

  async function readRecords(uid, fromDate, endDate) {
    const [names, rows] = await Promise.all([readOptions(uid), runQuery(uid, fromDate, endDate, ALL_FIELDS)]);
    return rows.map((t) => toOutput(t.id, t, names));
  }

  /**
   * fromMonth から toMonth まで (どちらも含む) の記録を、日付の古い順に返す。
   * amountsOnly なら、合計を出すための日付・収入か支出か・金額だけを読む (読む量を減らすため)
   */
  async function getTransactions(fromMonth, toMonth, { amountsOnly = false } = {}) {
    access.open({ write: false });
    const uid = await getUid();
    const [fromDate, endDate] = [`${fromMonth}-01`, `${addMonths(toMonth, 1)}-01`];
    if (!amountsOnly) return readRecords(uid, fromDate, endDate);
    const rows = await runQuery(uid, fromDate, endDate, AMOUNT_FIELDS);
    return rows.map(({ date, type, amount }) => ({ date, type, amount }));
  }

  if (!canWrite) return { getTransactions };

  // ---------- 書き込み ----------

  /** 選べるカテゴリと支払い方法。直前にアプリで変えた分も反映されるよう、毎回読み直す */
  async function getEntryOptions() {
    access.open({ write: true });
    const { categories, paymentMethods } = await readOptions(await getUid(), { fresh: true });
    return { categories, paymentMethods };
  }

  /** その日の記録。同じ記録が既にあるかを確かめるのに使う (月ぜんぶを読むより、読む件数が少ない) */
  async function getTransactionsOn(date) {
    access.open({ write: true });
    return readRecords(await getUid(), date, addDays(date, 1));
  }

  /** 記録を 1 件追加し、追加した記録を AI に見せる形で返す */
  async function addTransaction({ type, date, amount, categoryId, paymentMethodId, memo }) {
    access.open({ write: true });
    const uid = await getUid();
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
    access.open({ write: true });
    const uid = await getUid();
    meter.checkReads();
    const document = await request(
      `${documentsUrl()}/users/${encodeURIComponent(uid)}/transactions/${encodeURIComponent(id)}?prettyPrint=false`,
      { allowMissing: true },
    );
    meter.addReads(1);
    if (!document) return undefined;
    const record = decodeFields(document.fields);
    return { record, output: toOutput(id, record, await readOptions(uid)), updateTime: document.updateTime };
  }

  /**
   * getTransaction で読んだ記録の、changes にある項目だけを変える。値が undefined の項目は消す。
   * 読んでからほかで変更されていたら、書き込まずにエラーにする
   */
  async function updateTransaction(id, { record, updateTime }, changes) {
    access.open({ write: true });
    const uid = await getUid();
    const fields = { ...changes, updatedAt: now().toISOString() };
    await sendWrite({ uid, id, fields, updateMask: Object.keys(fields), condition: { updateTime } });
    return toOutput(id, { ...record, ...fields }, await readOptions(uid));
  }

  return {
    getTransactions,
    writer: { getEntryOptions, getTransactionsOn, addTransaction, getTransaction, updateTransaction },
  };
}
