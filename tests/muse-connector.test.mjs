// muse-connector (AI エージェントが家計簿を読み書きするための MCP サーバー) のテスト。npm run test:muse
// 書き込んだ記録がデータベースのルールに合うかは、エミュレーターを使う muse-connector-write.test.mjs で確かめる
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, test } from 'node:test';
import { createFirestoreSource } from '../muse-connector/src/firestore.js';
import { parseServiceAccount } from '../muse-connector/src/google-auth.js';
import worker from '../muse-connector/src/index.js';
import { PROTOCOL_VERSIONS, ToolError } from '../muse-connector/src/mcp.js';
import { addMonths } from '../muse-connector/src/months.js';
import { createSampleSource } from '../muse-connector/src/sample-data.js';
import { createTools } from '../muse-connector/src/tools.js';

const TOKEN = 'test-token-0123456789-abcdefghijklmnopqrstuvwxyz';
const ENV = { MCP_TOKEN: TOKEN };
const ORIGIN = 'https://kakeibo-muse.example.workers.dev';

function post(body, { token = TOKEN, raw = false } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const request = new Request(`${ORIGIN}/mcp`, { method: 'POST', headers, body: raw ? body : JSON.stringify(body) });
  return worker.fetch(request, ENV);
}

async function rpc(method, params, id = 1) {
  const response = await post({ jsonrpc: '2.0', id, method, params });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type'), /application\/json/);
  const message = await response.json();
  assert.equal(message.jsonrpc, '2.0');
  assert.equal(message.id, id);
  return message;
}

async function callTool(name, args) {
  const { result, error } = await rpc('tools/call', { name, arguments: args });
  assert.equal(error, undefined);
  const text = result.content[0].text;
  return { isError: result.isError === true, text, output: result.isError ? undefined : JSON.parse(text) };
}

const total = (rows) => rows.reduce((sum, row) => sum + row.amount, 0);

describe('接続と認証', () => {
  test('/mcp 以外は 404', async () => {
    for (const path of ['/', '/mcp/x', '/favicon.ico']) {
      const response = await worker.fetch(new Request(`${ORIGIN}${path}`), ENV);
      assert.equal(response.status, 404, path);
    }
  });

  test('合言葉が登録されていない・短いときは、正しそうな要求でも断る', async () => {
    for (const env of [{}, { MCP_TOKEN: '' }, { MCP_TOKEN: 'too-short' }]) {
      const request = new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.MCP_TOKEN ?? ''}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal((await worker.fetch(request, env)).status, 503);
    }
  });

  test('合言葉が無い・違う・形が違うときは 401 で、中身を返さない', async () => {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    for (const authorization of [undefined, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, `Basic ${TOKEN}`, TOKEN]) {
      const headers = authorization ? { Authorization: authorization } : {};
      const request = new Request(`${ORIGIN}/mcp`, { method: 'POST', headers, body: JSON.stringify(ping) });
      const response = await worker.fetch(request, ENV);
      assert.equal(response.status, 401, String(authorization));
      assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer');
      assert.equal(await response.text(), 'Unauthorized');
    }
  });

  test('POST 以外は 405', async () => {
    for (const method of ['GET', 'DELETE']) {
      const request = new Request(`${ORIGIN}/mcp`, { method, headers: { Authorization: `Bearer ${TOKEN}` } });
      const response = await worker.fetch(request, ENV);
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get('Allow'), 'POST');
    }
  });
});

describe('MCP のやり取り', () => {
  test('initialize では相手の版に合わせ、知らない版にはいちばん新しい版で答える', async () => {
    const { result } = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    assert.equal(result.protocolVersion, '2025-06-18');
    assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
    assert.equal(result.serverInfo.name, 'kakeibo');
    assert.match(result.instructions, /架空/);

    const newer = await rpc('initialize', { protocolVersion: '2099-01-01', capabilities: {} });
    assert.equal(newer.result.protocolVersion, PROTOCOL_VERSIONS[0]);
  });

  test('通知と ping', async () => {
    const response = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(response.status, 202);
    assert.equal(await response.text(), '');
    assert.deepEqual((await rpc('ping')).result, {});
  });

  test('書き込み用の鍵が無ければ、tools/list は読むだけのツールを返す', async () => {
    const { result } = await rpc('tools/list');
    assert.deepEqual(
      result.tools.map((tool) => tool.name),
      ['get_month_summary', 'list_transactions', 'get_monthly_trend'],
    );
    for (const tool of result.tools) {
      assert.equal(tool.inputSchema.type, 'object', tool.name);
      assert.equal(tool.annotations.readOnlyHint, true, tool.name);
      assert.equal(tool.annotations.destructiveHint, false, tool.name);
      assert.equal(typeof tool.run, 'undefined', tool.name);
    }
  });

  test('知らないメソッドとツールは JSON-RPC のエラー', async () => {
    assert.equal((await rpc('resources/list')).error.code, -32601);
    assert.equal((await rpc('tools/call', { name: 'delete_all', arguments: {} })).error.code, -32602);
    assert.equal((await rpc('tools/call', { name: 'get_month_summary', arguments: [] })).error.code, -32602);
  });

  test('読めない JSON は 400', async () => {
    const response = await post('{', { raw: true });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, -32700);
  });

  test('まとめて送られた要求には、通知を除いてまとめて答える', async () => {
    const response = await post([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b', method: 'tools/list' },
    ]);
    assert.equal(response.status, 200);
    const messages = await response.json();
    assert.deepEqual(
      messages.map((message) => message.id),
      [1, 'b'],
    );
  });
});

describe('ツール', () => {
  test('get_month_summary の合計と内訳が合う', async () => {
    const { output } = await callTool('get_month_summary', { month: '2026-10' });
    assert.equal(output.month, '2026-10');
    assert.match(output.note, /架空/);
    assert.ok(output.income > 0 && output.expense > 0);
    assert.equal(output.balance, output.income - output.expense);
    assert.equal(total(output.expenseByCategory), output.expense);
    assert.equal(total(output.expenseByPaymentMethod), output.expense);
    assert.equal(total(output.incomeByCategory), output.income);
    const shares = output.expenseByCategory.reduce((sum, row) => sum + row.sharePercent, 0);
    assert.ok(Math.abs(shares - 100) < 1, String(shares));
    const amounts = output.expenseByCategory.map((row) => row.amount);
    assert.deepEqual(amounts, [...amounts].sort((a, b) => b - a));
  });

  test('list_transactions で絞り込み、新しい日付から並べる', async () => {
    const { output } = await callTool('list_transactions', {
      month: '2026-10',
      type: 'expense',
      category: '食',
      limit: 3,
    });
    assert.ok(output.matchedCount >= output.transactions.length);
    assert.equal(output.shownCount, output.transactions.length);
    assert.ok(output.transactions.length > 0 && output.transactions.length <= 3);
    assert.equal(output.matchedIncome, 0);
    for (const t of output.transactions) {
      assert.equal(t.type, 'expense');
      assert.equal(t.category, '食費');
      assert.ok(t.date.startsWith('2026-10-'));
    }
    const dates = output.transactions.map((t) => t.date);
    assert.deepEqual(dates, [...dates].sort().reverse());

    const { output: rent } = await callTool('list_transactions', { month: '2026-10', keyword: '家賃' });
    assert.deepEqual(
      rent.transactions.map((t) => [t.category, t.amount]),
      [['住居費', 65000]],
    );
  });

  test('get_monthly_trend は古い月から並び、各月の合計がまとめと合う', async () => {
    const { output } = await callTool('get_monthly_trend', { months: '3', endMonth: '2026-10' });
    assert.deepEqual(
      output.months.map((row) => row.month),
      ['2026-08', '2026-09', '2026-10'],
    );
    const { output: october } = await callTool('get_month_summary', { month: '2026-10' });
    assert.deepEqual(output.months[2], {
      month: '2026-10',
      income: october.income,
      expense: october.expense,
      balance: october.balance,
    });
  });

  test('使い方の誤りは、AI が直せるようツールの結果 (isError) で返す', async () => {
    const cases = [
      ['get_month_summary', { month: '2026-13' }, /YYYY-MM/],
      ['get_month_summary', { month: 202610 }, /YYYY-MM/],
      ['list_transactions', { limit: 0 }, /1〜200/],
      ['list_transactions', { type: 'transfer' }, /income/],
      ['list_transactions', { keyword: 'あ'.repeat(101) }, /100 文字/],
      ['get_monthly_trend', { months: 25 }, /1〜24/],
    ];
    for (const [name, args, message] of cases) {
      const result = await callTool(name, args);
      assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(result.text, message);
    }
  });
});

describe('日付と架空のデータ', () => {
  test('月を省略すると日本時間の今月になる', async () => {
    // 2026-12-31 15:30 (UTC) は日本時間で 2027-01-01 0:30
    const now = () => new Date('2026-12-31T15:30:00Z');
    const tools = createTools(createSampleSource({ now }), { now });
    const summary = await tools.find((tool) => tool.name === 'get_month_summary').run({});
    assert.equal(summary.month, '2027-01');
  });

  test('日本時間の今日より後の記録は返さない', async () => {
    // 2026-12-11 15:30 (UTC) は日本時間で 2026-12-12 0:30
    const source = createSampleSource({ now: () => new Date('2026-12-11T15:30:00Z') });
    const december = await source.getTransactions('2026-12', '2026-12');
    assert.ok(december.length > 0);
    assert.ok(december.every((t) => t.date <= '2026-12-12'));
    assert.deepEqual(await source.getTransactions('2027-01', '2027-02'), []);
  });

  test('同じ月は何度読んでも同じ記録になる', async () => {
    const source = createSampleSource({ now: () => new Date('2026-12-11T00:00:00Z') });
    assert.deepEqual(await source.getTransactions('2026-09', '2026-10'), await source.getTransactions('2026-09', '2026-10'));
  });

  test('addMonths は年をまたげる', () => {
    assert.equal(addMonths('2026-12', 1), '2027-01');
    assert.equal(addMonths('2026-01', -1), '2025-12');
    assert.equal(addMonths('2026-03', -14), '2025-01');
    assert.equal(addMonths('2026-10', 0), '2026-10');
  });
});

// ---------- 個人用の家計簿 (Firestore) を読む ----------

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DOCUMENTS = 'https://firestore.googleapis.com/v1/projects/test-project/databases/(default)/documents';
const { privateKey: PRIVATE_KEY, publicKey: PUBLIC_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const SERVICE_ACCOUNT = JSON.stringify({
  type: 'service_account',
  project_id: 'test-project',
  private_key_id: 'key-1',
  private_key: PRIVATE_KEY,
  client_email: 'reader@test-project.iam.gserviceaccount.com',
});
const WRITER_ACCOUNT = JSON.stringify({
  ...JSON.parse(SERVICE_ACCOUNT),
  client_email: 'writer@test-project.iam.gserviceaccount.com',
});

const str = (stringValue) => ({ stringValue });
const int = (n) => ({ integerValue: String(n) });
const doc = (path, fields = {}) => ({ name: `projects/test-project/databases/(default)/documents/${path}`, fields });
const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** 家計簿の記録 (Firestore に入っている形) */
const STORED = [
  { date: str('2026-10-31'), type: str('expense'), amount: int(800), categoryId: str('c1'), paymentMethodId: str('p1') },
  {
    date: str('2026-11-03'),
    type: str('expense'),
    amount: int(1200),
    categoryId: str('c1'),
    paymentMethodId: str('p1'),
    memo: str('ランチ'),
  },
  { date: str('2026-11-25'), type: str('income'), amount: int(215000), categoryId: str('c2'), paymentMethodId: str('p1') },
  { date: str('2026-11-30'), type: str('expense'), amount: int(500), categoryId: str('gone'), paymentMethodId: str('gone') },
  { date: str('2026-11-05'), type: str('transfer'), amount: int(100) },
  { date: str('2026-12-01'), type: str('expense'), amount: int(300), categoryId: str('c1'), paymentMethodId: str('p1') },
  {
    date: str('2026-12-10'),
    type: str('expense'),
    amount: int(4000),
    categoryId: str('c1'),
    paymentMethodId: str('p2'),
    memo: str('外食'),
    billingMonth: str('2027-02'),
  },
];
const STORED_AT = '2026-12-11T00:00:00.123456Z';

/**
 * Google (トークンの発行と Firestore) の代わりに答える fetch。届いた要求を calls に残す。
 * 中で assert すると、作り物の fetch の誤りが「接続できない」エラーに紛れるので、確かめるのは後で行う
 */
function fakeGoogle({ users = ['uid-1'], tokenStatus, firestoreStatus, onWrite } = {}) {
  const calls = [];
  async function fetch(url, init = {}) {
    calls.push({ url, init });
    if (url === TOKEN_URL) {
      if (tokenStatus) return jsonResponse({ error: 'invalid_grant', error_description: 'secret detail' }, tokenStatus);
      const claims = new URLSearchParams(init.body).get('assertion').split('.')[1];
      const { iss } = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'));
      const token = iss.startsWith('writer@') ? 'access-writer' : 'access-1';
      return jsonResponse({ access_token: token, expires_in: 3599, token_type: 'Bearer' });
    }
    if (firestoreStatus) return jsonResponse({ error: { message: 'secret detail' } }, firestoreStatus);
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/v1/projects/test-project/databases/(default)/documents/', '');
    if (path === 'users') return jsonResponse({ documents: users.map((uid) => doc(`users/${uid}`)) });
    if (path === 'users/uid-1/categories') {
      // 2 ページに分けて返す
      return searchParams.get('pageToken') === 'next'
        ? jsonResponse({
            documents: [
              doc('users/uid-1/categories/c2', { name: str('給料'), type: str('income'), sortOrder: int(1) }),
              doc('users/uid-1/categories/c3', { name: str('日用品'), type: str('expense'), sortOrder: int(1) }),
            ],
          })
        : jsonResponse({
            documents: [doc('users/uid-1/categories/c1', { name: str('食費'), type: str('expense'), sortOrder: int(2) })],
            nextPageToken: 'next',
          });
    }
    if (path === 'users/uid-1/paymentMethods') {
      return jsonResponse({
        documents: [
          doc('users/uid-1/paymentMethods/p1', { name: str('現金'), kind: str('cash'), sortOrder: int(1) }),
          doc('users/uid-1/paymentMethods/p2', { name: str('PayPayカード'), kind: str('credit_card'), sortOrder: int(2) }),
        ],
      });
    }
    if (path.startsWith('users/uid-1/transactions/')) {
      const stored = STORED[Number(/\/t(\d+)$/.exec(path)?.[1])];
      return stored ? jsonResponse({ ...doc(path, stored), updateTime: STORED_AT }) : jsonResponse({}, 404);
    }
    if (pathname.endsWith('/documents:commit')) {
      return onWrite ? onWrite() : jsonResponse({ writeResults: [{ updateTime: STORED_AT }], commitTime: STORED_AT });
    }
    if (path === 'users/uid-1:runQuery') {
      const { select, where } = JSON.parse(init.body).structuredQuery;
      const [from, to] = where.compositeFilter.filters.map((f) => f.fieldFilter.value.stringValue);
      const fields = select.fields.map((f) => f.fieldPath);
      const rows = STORED.filter((t) => t.date.stringValue >= from && t.date.stringValue < to).map((t) => ({
        document: doc(`users/uid-1/transactions/t${STORED.indexOf(t)}`, Object.fromEntries(fields.filter((f) => f in t).map((f) => [f, t[f]]))),
        readTime: '2026-12-11T00:00:00Z',
      }));
      return jsonResponse([...rows, { readTime: '2026-12-11T00:00:00Z' }]);
    }
    return jsonResponse({ error: { message: 'not found' } }, 404);
  }
  const count = (part) => calls.filter((call) => call.url.includes(part)).length;
  return { fetch, calls, count };
}

/** トークンの発行に送った署名付きの JWT が正しいかを確かめる */
function assertSignedAssertion(call) {
  const params = new URLSearchParams(call.init.body);
  assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header, claims, signature] = params.get('assertion').split('.');
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${claims}`);
  assert.ok(verifier.verify(PUBLIC_KEY, Buffer.from(signature, 'base64url')), '署名が鍵と合わない');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')), {
    alg: 'RS256',
    typ: 'JWT',
    kid: 'key-1',
  });
  const body = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'));
  assert.equal(body.iss, 'reader@test-project.iam.gserviceaccount.com');
  assert.equal(body.aud, TOKEN_URL);
  assert.equal(body.scope, 'https://www.googleapis.com/auth/datastore');
  assert.equal(body.exp - body.iat, 3600);
}

async function rejectsWithToolError(promise, message) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof ToolError, String(e));
    assert.match(e.message, message);
    assert.doesNotMatch(e.message, /secret detail/);
    return true;
  });
}

describe('個人用の家計簿 (Firestore) を読む', () => {
  test('期間の記録を読み、カテゴリと支払い方法を名前に直す', async () => {
    const google = fakeGoogle();
    const source = createFirestoreSource(SERVICE_ACCOUNT, { fetch: google.fetch });
    const transactions = await source.getTransactions('2026-11', '2026-11');
    assert.deepEqual(transactions, [
      { id: 't1', date: '2026-11-03', type: 'expense', amount: 1200, category: '食費', paymentMethod: '現金', memo: 'ランチ' },
      { id: 't2', date: '2026-11-25', type: 'income', amount: 215000, category: '給料', paymentMethod: '現金', memo: '' },
      { id: 't3', date: '2026-11-30', type: 'expense', amount: 500, category: '(削除済み)', paymentMethod: '(削除済み)', memo: '' },
    ]);

    assertSignedAssertion(google.calls.find((call) => call.url === TOKEN_URL));
    for (const call of google.calls.filter((c) => c.url !== TOKEN_URL)) {
      assert.equal(call.init.headers?.Authorization, 'Bearer access-1', call.url);
      assert.ok(call.url.startsWith(`${DOCUMENTS}/users`), call.url);
    }
    const query = google.calls.find((call) => call.url.includes(':runQuery'));
    assert.equal(query.url, `${DOCUMENTS}/users/uid-1:runQuery?prettyPrint=false`);
    assert.equal(query.init.method, 'POST');
    const { from, where } = JSON.parse(query.init.body).structuredQuery;
    assert.deepEqual(from, [{ collectionId: 'transactions' }]);
    assert.deepEqual(
      where.compositeFilter.filters.map((f) => [f.fieldFilter.op, f.fieldFilter.value.stringValue]),
      [
        ['GREATER_THAN_OR_EQUAL', '2026-11-01'],
        ['LESS_THAN', '2026-12-01'],
      ],
    );
  });

  test('amountsOnly では名前を読まず、日付・収入か支出か・金額だけを返す', async () => {
    const google = fakeGoogle();
    const source = createFirestoreSource(SERVICE_ACCOUNT, { fetch: google.fetch });
    const transactions = await source.getTransactions('2026-10', '2026-11', { amountsOnly: true });
    assert.deepEqual(transactions, [
      { date: '2026-10-31', type: 'expense', amount: 800 },
      { date: '2026-11-03', type: 'expense', amount: 1200 },
      { date: '2026-11-25', type: 'income', amount: 215000 },
      { date: '2026-11-30', type: 'expense', amount: 500 },
    ]);
    assert.equal(google.count('/categories'), 0);
    assert.equal(google.count('/paymentMethods'), 0);
    const { select } = JSON.parse(google.calls.find((call) => call.url.includes(':runQuery')).init.body).structuredQuery;
    assert.deepEqual(
      select.fields.map((f) => f.fieldPath),
      ['date', 'type', 'amount'],
    );
  });

  test('アクセストークン・アカウント・名前は使い回し、期限が近づいたら取り直す', async () => {
    const google = fakeGoogle();
    let nowMs = Date.parse('2026-12-11T00:00:00Z');
    const source = createFirestoreSource(SERVICE_ACCOUNT, { fetch: google.fetch, now: () => new Date(nowMs) });
    await source.getTransactions('2026-11', '2026-11');
    await source.getTransactions('2026-10', '2026-10');
    assert.deepEqual(
      [TOKEN_URL, '/users?', '/categories?', '/paymentMethods?', ':runQuery'].map(google.count),
      [1, 1, 2, 1, 2], // カテゴリは 2 ページ
    );

    nowMs += 59 * 60 * 1000;
    await source.getTransactions('2026-11', '2026-11');
    assert.deepEqual(
      [TOKEN_URL, '/users?', '/categories?', '/paymentMethods?', ':runQuery'].map(google.count),
      [2, 2, 4, 2, 3],
    );
  });

  test('アカウントのデータが 0 件・2 件以上なら読まない', async () => {
    for (const [users, message] of [
      [[], /ログインしてください/],
      [['uid-1', 'uid-2'], /複数のアカウント/],
    ]) {
      const google = fakeGoogle({ users });
      const source = createFirestoreSource(SERVICE_ACCOUNT, { fetch: google.fetch });
      await rejectsWithToolError(source.getTransactions('2026-11', '2026-11'), message);
      assert.equal(google.count(':runQuery'), 0);
    }
  });

  test('Google が断ったときは、応答の本文を見せずに状態の番号と確かめることを伝える', async () => {
    const denied = createFirestoreSource(SERVICE_ACCOUNT, { fetch: fakeGoogle({ firestoreStatus: 403 }).fetch });
    await rejectsWithToolError(denied.getTransactions('2026-11', '2026-11'), /応答 403.*閲覧者/);

    const revoked = createFirestoreSource(SERVICE_ACCOUNT, { fetch: fakeGoogle({ tokenStatus: 400 }).fetch });
    await rejectsWithToolError(revoked.getTransactions('2026-11', '2026-11'), /アクセストークン.*400/);

    const offline = createFirestoreSource(SERVICE_ACCOUNT, {
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await rejectsWithToolError(offline.getTransactions('2026-11', '2026-11'), /接続できません/);
  });

  test('鍵が壊れているときは、ツールを呼んだときに伝える', async () => {
    const google = fakeGoogle();
    const broken = createFirestoreSource('{"type":"service_account"', { fetch: google.fetch });
    await rejectsWithToolError(broken.getTransactions('2026-11', '2026-11'), /JSON/);
    const badKey = JSON.stringify({ ...JSON.parse(SERVICE_ACCOUNT), private_key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n' });
    await rejectsWithToolError(
      createFirestoreSource(badKey, { fetch: google.fetch }).getTransactions('2026-11', '2026-11'),
      /秘密鍵/,
    );
    assert.equal(google.calls.length, 0);

    for (const key of [{}, { ...JSON.parse(SERVICE_ACCOUNT), type: 'authorized_user' }, { ...JSON.parse(SERVICE_ACCOUNT), project_id: 'Bad/Project' }]) {
      assert.throws(() => parseServiceAccount(JSON.stringify(key)), ToolError);
    }
  });

  test('鍵が登録されていれば、架空のデータではなく家計簿の記録を答える', async (t) => {
    const google = fakeGoogle();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = google.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });
    const env = { ...ENV, FIREBASE_SERVICE_ACCOUNT: SERVICE_ACCOUNT };
    async function call(method, params) {
      const request = new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const response = await worker.fetch(request, env);
      assert.equal(response.status, 200);
      return (await response.json()).result;
    }

    const init = await call('initialize', { protocolVersion: '2025-11-25', capabilities: {} });
    assert.doesNotMatch(init.instructions, /架空/);

    const summary = await call('tools/call', { name: 'get_month_summary', arguments: { month: '2026-11' } });
    assert.notEqual(summary.isError, true, summary.content[0].text);
    const output = JSON.parse(summary.content[0].text);
    assert.equal(output.note, undefined);
    assert.deepEqual(
      [output.income, output.expense, output.balance, output.transactionCount],
      [215000, 1700, 213300, 3],
    );
    assert.deepEqual(output.expenseByCategory.map((row) => [row.category, row.amount]), [
      ['食費', 1200],
      ['(削除済み)', 500],
    ]);

    const trend = await call('tools/call', { name: 'get_monthly_trend', arguments: { months: 2, endMonth: '2026-11' } });
    assert.deepEqual(JSON.parse(trend.content[0].text).months, [
      { month: '2026-10', income: 0, expense: 800, balance: -800 },
      { month: '2026-11', income: 215000, expense: 1700, balance: 213300 },
    ]);
  });
});

// ---------- 記録を追加・訂正する ----------

describe('記録を追加・訂正する', () => {
  // 日本時間では 2026-12-12 0:30
  const now = () => new Date('2026-12-11T15:30:00Z');

  const isWrite = (call) => call.url === `${DOCUMENTS}:commit?prettyPrint=false`;
  const transactionName = (id) => doc(`users/uid-1/transactions/${id}`).name;

  function setup(options) {
    const google = fakeGoogle(options);
    const source = createFirestoreSource(SERVICE_ACCOUNT, { writerKey: WRITER_ACCOUNT, fetch: google.fetch, now });
    const tools = createTools(source, { now });
    const run = (name, args = {}) => tools.find((tool) => tool.name === name).run(args);
    const writes = () => google.calls.filter(isWrite).flatMap((call) => JSON.parse(call.init.body).writes);
    return { google, run, writes };
  }

  const LUNCH = { type: 'expense', amount: 800, category: '食費', paymentMethod: '現金' };

  test('書き込み用の鍵が登録されているときだけ、書き込みのツールを出す', async () => {
    async function listTools(env) {
      const call = async (method) => {
        const request = new Request(`${ORIGIN}/mcp`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }),
        });
        return (await (await worker.fetch(request, { ...ENV, ...env })).json()).result;
      };
      return { tools: (await call('tools/list')).tools, instructions: (await call('initialize')).instructions };
    }

    const writable = await listTools({ FIREBASE_SERVICE_ACCOUNT: SERVICE_ACCOUNT, FIREBASE_WRITER_SERVICE_ACCOUNT: WRITER_ACCOUNT });
    assert.deepEqual(
      writable.tools.map(({ name, annotations: a }) => [name, a.readOnlyHint, a.destructiveHint, a.idempotentHint]),
      [
        ['get_month_summary', true, false, true],
        ['list_transactions', true, false, true],
        ['get_monthly_trend', true, false, true],
        ['list_entry_options', true, false, true],
        ['add_transaction', false, false, false],
        ['update_transaction', false, true, true],
      ],
    );
    assert.match(writable.instructions, /add_transaction/);
    assert.doesNotMatch(writable.instructions, /読むだけ/);

    // 書き込み用の鍵を外すと、すぐに読むだけに戻る。読むための鍵が無いときも、書き込みはできない
    for (const env of [
      { FIREBASE_SERVICE_ACCOUNT: SERVICE_ACCOUNT },
      { FIREBASE_SERVICE_ACCOUNT: SERVICE_ACCOUNT, FIREBASE_WRITER_SERVICE_ACCOUNT: ' ' },
      { FIREBASE_WRITER_SERVICE_ACCOUNT: WRITER_ACCOUNT },
    ]) {
      const readOnly = await listTools(env);
      assert.equal(readOnly.tools.length, 3);
      assert.ok(readOnly.tools.every((tool) => tool.annotations.readOnlyHint));
      assert.match(readOnly.instructions, /読むだけ/);
    }
  });

  test('list_entry_options は、選べる名前をアプリと同じ並び順で返す', async () => {
    const { run } = setup();
    assert.deepEqual(await run('list_entry_options'), {
      today: '2026-12-12',
      expenseCategories: ['日用品', '食費'],
      incomeCategories: ['給料'],
      paymentMethods: [
        { name: '現金', kind: '現金' },
        { name: 'PayPayカード', kind: 'クレジットカード' },
      ],
    });
  });

  test('add_transaction は、アプリと同じ形で書き込み用の鍵を使って 1 件だけ書く', async () => {
    const { google, run, writes } = setup();
    // 全角・半角や大文字・小文字の違いは同じ名前とみなし、日付は省略すると日本時間の今日になる
    const { added } = await run('add_transaction', { ...LUNCH, amount: '800', paymentMethod: 'ＰａｙＰａｙカード', memo: ' ランチ ' });
    const { id, ...rest } = added;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(rest, {
      date: '2026-12-12',
      type: 'expense',
      amount: 800,
      category: '食費',
      paymentMethod: 'PayPayカード',
      memo: 'ランチ',
    });

    assert.equal(writes().length, 1);
    const [{ update, updateMask, currentDocument }] = writes();
    assert.equal(update.name, transactionName(id));
    assert.equal(updateMask, undefined);
    assert.deepEqual(currentDocument, { exists: false });
    assert.deepEqual(update.fields, {
      type: str('expense'),
      date: str('2026-12-12'),
      amount: int(800),
      categoryId: str('c1'),
      paymentMethodId: str('p2'),
      memo: str('ランチ'),
      createdAt: str('2026-12-11T15:30:00.000Z'),
      updatedAt: str('2026-12-11T15:30:00.000Z'),
    });

    // 書き込み用の鍵は書き込みにだけ、読むための鍵は読むのにだけ使う
    for (const call of google.calls.filter((c) => c.url !== TOKEN_URL)) {
      const expected = isWrite(call) ? 'Bearer access-writer' : 'Bearer access-1';
      assert.equal(call.init.headers.Authorization, expected, call.url);
    }
  });

  test('add_transaction は、メモが無ければ項目ごと書かない', async () => {
    const { run, writes } = setup();
    await run('add_transaction', { ...LUNCH, memo: '  ' });
    assert.equal('memo' in writes()[0].update.fields, false);
  });

  test('add_transaction は、足りない・正しくない値では書かず、選べる名前を伝える', async () => {
    const cases = [
      [{ type: undefined }, /type/],
      [{ type: 'transfer' }, /income/],
      [{ amount: undefined }, /amount/],
      [{ amount: 0 }, /整数/],
      [{ amount: -100 }, /整数/],
      [{ amount: 100.5 }, /整数/],
      [{ amount: 1_000_000_000_001 }, /整数/],
      [{ date: '2026-02-30' }, /実際にある日付/],
      [{ date: '2026/12/01' }, /実際にある日付/],
      [{ memo: 'あ'.repeat(1001) }, /1000 文字/],
      [{ category: undefined }, /選べる名前: 日用品、食費/],
      [{ category: '食' }, /「食」.*選べる名前: 日用品、食費/],
      [{ category: '給料' }, /支出のカテゴリはありません/],
      [{ type: 'income' }, /収入のカテゴリはありません.*給料/],
      [{ paymentMethod: undefined }, /選べる名前: 現金、PayPayカード/],
      [{ paymentMethod: 'PayPay' }, /選べる名前: 現金、PayPayカード/],
      [{ allowDuplicate: 'yes' }, /true か false/],
    ];
    const { run, writes } = setup();
    for (const [args, message] of cases) {
      await rejectsWithToolError(run('add_transaction', { ...LUNCH, ...args }), message);
    }
    assert.equal(writes().length, 0);
  });

  test('add_transaction は、まったく同じ記録があれば、確かめたと言われるまで追加しない', async () => {
    const { run, writes } = setup();
    const same = { type: 'expense', date: '2026-11-03', amount: 1200, category: '食費', paymentMethod: '現金', memo: 'ランチ' };
    await rejectsWithToolError(run('add_transaction', same), /既にある.*t1.*allowDuplicate/);
    assert.equal(writes().length, 0);
    await run('add_transaction', { ...same, allowDuplicate: true });
    await run('add_transaction', { ...same, memo: 'カフェ' });
    assert.equal(writes().length, 2);
  });

  test('update_transaction は、変わる項目だけを、読んだときのままなら書き換える', async () => {
    const { run, writes } = setup();
    const { before, after } = await run('update_transaction', { id: 't1', amount: 1300, category: '日用品', paymentMethod: '現金', memo: '' });
    assert.deepEqual(before, {
      id: 't1',
      date: '2026-11-03',
      type: 'expense',
      amount: 1200,
      category: '食費',
      paymentMethod: '現金',
      memo: 'ランチ',
    });
    assert.deepEqual(after, { ...before, amount: 1300, category: '日用品', memo: '' });

    assert.equal(writes().length, 1);
    const [{ update, updateMask, currentDocument }] = writes();
    assert.equal(update.name, transactionName('t1'));
    assert.deepEqual(currentDocument, { updateTime: STORED_AT });
    // メモは書き換える項目に入れて値を渡さない (項目ごと消える)。支払い方法は同じなので入れない
    assert.deepEqual([...updateMask.fieldPaths].sort(), ['amount', 'categoryId', 'memo', 'updatedAt']);
    assert.deepEqual(update.fields, {
      amount: int(1300),
      categoryId: str('c3'),
      updatedAt: str('2026-12-11T15:30:00.000Z'),
    });
  });

  test('update_transaction は、変わるところが無ければ書かない', async () => {
    const { run, writes } = setup();
    const result = await run('update_transaction', { id: 't1', amount: 1200, memo: 'ランチ' });
    assert.match(result.message, /変更しませんでした/);
    assert.equal(result.transaction.id, 't1');
    assert.equal(writes().length, 0);
  });

  test('update_transaction は、支払月を変えたカードの記録の日付と支払い方法を変えない', async () => {
    const { run, writes } = setup();
    for (const args of [{ date: '2026-12-09' }, { paymentMethod: '現金', amount: 1 }]) {
      await rejectsWithToolError(run('update_transaction', { id: 't6', ...args }), /支払月.*アプリ/);
    }
    assert.equal(writes().length, 0);
    const { after } = await run('update_transaction', { id: 't6', amount: 4200, date: '2026-12-10' });
    assert.equal(after.amount, 4200);
  });

  test('update_transaction は、無い記録・ほかの場所を指す ID・正しくない値では書かない', async () => {
    const { google, run, writes } = setup();
    await rejectsWithToolError(run('update_transaction', { id: 'nothing', amount: 1 }), /その ID の記録はありません/);
    await rejectsWithToolError(run('update_transaction', { id: 't1' }), /変える項目/);
    await rejectsWithToolError(run('update_transaction', { id: 't1', category: '給料' }), /支出のカテゴリはありません/);
    google.calls.length = 0;
    for (const id of [undefined, '', 1, '.', '..', '../categories/c1', 't1/x/y', 'あ'.repeat(65)]) {
      await rejectsWithToolError(run('update_transaction', { id, amount: 1 }), /ID/);
    }
    assert.equal(google.calls.length, 0);

    // ? や # などは、場所の区切りにならないよう変換して送る
    await rejectsWithToolError(run('update_transaction', { id: 't1?x=1#y', amount: 1 }), /その ID の記録はありません/);
    assert.ok(google.calls.some((call) => call.url.includes('/transactions/t1%3Fx%3D1%23y?')));
    assert.equal(writes().length, 0);
  });

  test('書き込みが届いたか分からないときは、送り直す前に確かめるよう伝える', async () => {
    const cases = [
      [() => Promise.reject(new TypeError('fetch failed')), /list_transactions で確かめて/],
      [() => jsonResponse({ error: { message: 'secret detail' } }, 503), /list_transactions で確かめて/],
      [() => jsonResponse({ error: { message: 'secret detail' } }, 403), /応答 403.*Cloud Datastore ユーザー/],
    ];
    for (const [onWrite, message] of cases) {
      const { run, writes } = setup({ onWrite });
      await rejectsWithToolError(run('add_transaction', LUNCH), message);
      assert.equal(writes().length, 1, '自動では送り直さない');
    }
    const conflict = () => jsonResponse({ error: { status: 'FAILED_PRECONDITION', message: 'secret detail' } }, 400);
    await rejectsWithToolError(setup({ onWrite: conflict }).run('update_transaction', { id: 't1', amount: 1 }), /ほかで変更/);
  });

  test('書き込み用の鍵が別のプロジェクトのもの・壊れているときは、読めるが書けない', async () => {
    const otherProject = JSON.stringify({ ...JSON.parse(WRITER_ACCOUNT), project_id: 'other-project' });
    for (const [writerKey, message] of [
      [otherProject, /FIREBASE_WRITER_SERVICE_ACCOUNT.*別のプロジェクト/],
      ['{', /FIREBASE_WRITER_SERVICE_ACCOUNT.*JSON/],
    ]) {
      const google = fakeGoogle();
      const source = createFirestoreSource(SERVICE_ACCOUNT, { writerKey, fetch: google.fetch, now });
      const tools = createTools(source, { now });
      await rejectsWithToolError(tools.find((tool) => tool.name === 'add_transaction').run(LUNCH), message);
      assert.equal(google.calls.filter(isWrite).length, 0);
      assert.equal((await source.getTransactions('2026-11', '2026-11')).length, 3);
    }
  });
});
