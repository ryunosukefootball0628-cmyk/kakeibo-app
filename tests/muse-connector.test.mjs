// muse-connector (AI エージェントが家計簿を読むための MCP サーバー) のテスト。npm run test:muse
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

  test('tools/list は読むだけのツールを返す', async () => {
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
];

/**
 * Google (トークンの発行と Firestore) の代わりに答える fetch。届いた要求を calls に残す。
 * 中で assert すると、作り物の fetch の誤りが「接続できない」エラーに紛れるので、確かめるのは後で行う
 */
function fakeGoogle({ users = ['uid-1'], tokenStatus, firestoreStatus } = {}) {
  const calls = [];
  async function fetch(url, init = {}) {
    calls.push({ url, init });
    if (url === TOKEN_URL) {
      if (tokenStatus) return jsonResponse({ error: 'invalid_grant', error_description: 'secret detail' }, tokenStatus);
      return jsonResponse({ access_token: 'access-1', expires_in: 3599, token_type: 'Bearer' });
    }
    if (firestoreStatus) return jsonResponse({ error: { message: 'secret detail' } }, firestoreStatus);
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/v1/projects/test-project/databases/(default)/documents/', '');
    if (path === 'users') return jsonResponse({ documents: users.map((uid) => doc(`users/${uid}`)) });
    if (path === 'users/uid-1/categories') {
      // 2 ページに分けて返す
      return searchParams.get('pageToken') === 'next'
        ? jsonResponse({ documents: [doc('users/uid-1/categories/c2', { name: str('給料') })] })
        : jsonResponse({ documents: [doc('users/uid-1/categories/c1', { name: str('食費') })], nextPageToken: 'next' });
    }
    if (path === 'users/uid-1/paymentMethods') {
      return jsonResponse({ documents: [doc('users/uid-1/paymentMethods/p1', { name: str('現金') })] });
    }
    if (path === 'users/uid-1:runQuery') {
      const { select, where } = JSON.parse(init.body).structuredQuery;
      const [from, to] = where.compositeFilter.filters.map((f) => f.fieldFilter.value.stringValue);
      const fields = select.fields.map((f) => f.fieldPath);
      const rows = STORED.filter((t) => t.date.stringValue >= from && t.date.stringValue < to).map((t, i) => ({
        document: doc(`users/uid-1/transactions/t${i}`, Object.fromEntries(fields.filter((f) => f in t).map((f) => [f, t[f]]))),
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
      { date: '2026-11-03', type: 'expense', amount: 1200, category: '食費', paymentMethod: '現金', memo: 'ランチ' },
      { date: '2026-11-25', type: 'income', amount: 215000, category: '給料', paymentMethod: '現金', memo: '' },
      { date: '2026-11-30', type: 'expense', amount: 500, category: '(削除済み)', paymentMethod: '(削除済み)', memo: '' },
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
