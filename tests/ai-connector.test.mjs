// 一般用の MCP サーバー (muse-connector/src/general/) のテスト。npm run test:muse
// 本物のルールで、ほかの人の記録に届かないことは、エミュレーターを使う ai-connector-rules.test.mjs で確かめる
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createWorker } from '../muse-connector/src/general/index.js';
import { DAILY_LIMITS, MAX_CONNECTIONS, usageDay } from '../muse-connector/src/general/limits.js';
import { createToken, isToken, seal, unseal } from '../muse-connector/src/general/tokens.js';
import { createTestD1 } from './helpers/d1.mjs';

const PROJECT = 'test-project';
const APP = 'https://app.example';
const SERVER = 'https://kakeibo-ai.example.workers.dev';
const DOCUMENTS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const START = '2026-12-11T03:00:00Z';

const json = (body, status = 200) => Response.json(body, { status });
const authError = (message, status = 400) => json({ error: { code: status, message, status: 'INVALID_ARGUMENT' } }, status);

/** Firebase の ID トークンの形。署名は、このサーバーでは確かめない (Google に問い合わせる) */
function idTokenFor(uid, { provider = 'google.com', aud = PROJECT, serial = 0 } = {}) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part({ sub: uid, aud, firebase: { sign_in_provider: provider }, serial })}.signature`;
}
const uidOf = (idToken) => JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')).sub;

const RECORDS = {
  alice: [{ date: '2026-12-03', type: 'expense', amount: 1200, categoryId: 'c1', paymentMethodId: 'p1', memo: 'アリスのランチ' }],
  bob: [{ date: '2026-12-05', type: 'expense', amount: 9999, categoryId: 'c1', paymentMethodId: 'p1', memo: 'ボブの秘密' }],
};

const encode = (record) =>
  Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, typeof value === 'number' ? { integerValue: String(value) } : { stringValue: value }]),
  );

/** ログインと、本人の記録しか返さない Firestore を真似る */
function fakeGoogle({ now }) {
  const calls = [];
  const state = {
    // リフレッシュトークン → uid。中身を差し替えて、ログインが切れた・変わったときを試す
    sessions: { 'refresh-alice': 'alice', 'refresh-bob': 'bob' },
    refreshError: undefined,
    lookupError: undefined,
    rotateTo: undefined,
    provider: 'google.com',
    refreshCount: 0,
    extraRows: 0,
  };
  async function fetch(url, init = {}) {
    calls.push({ url, init });
    const { host, pathname } = new URL(url);
    if (host === 'securetoken.googleapis.com') {
      if (state.refreshError) return state.refreshError();
      const given = new URLSearchParams(init.body).get('refresh_token');
      const uid = state.sessions[given];
      if (!uid) return authError('INVALID_REFRESH_TOKEN');
      state.refreshCount += 1;
      return json({
        id_token: idTokenFor(uid, { provider: state.provider, serial: state.refreshCount }),
        refresh_token: state.rotateTo ?? given,
        expires_in: '3600',
        user_id: uid,
      });
    }
    if (host === 'identitytoolkit.googleapis.com') {
      if (state.lookupError) return state.lookupError();
      const { idToken } = JSON.parse(init.body);
      return idToken.endsWith('.signature') ? json({ users: [{ localId: uidOf(idToken) }] }) : authError('INVALID_ID_TOKEN');
    }

    // Firestore: 本人の場所だけを読み書きできる (firestore.rules の代わり)
    const uid = uidOf(init.headers.Authorization.replace('Bearer ', ''));
    const path = decodeURIComponent(pathname).split('/documents')[1];
    if (path === ':commit') {
      const [{ update }] = JSON.parse(init.body).writes;
      return update.name.includes(`/users/${uid}/`) ? json({ writeResults: [{}] }) : json({}, 403);
    }
    if (!path.startsWith(`/users/${uid}/`) && path !== `/users/${uid}:runQuery`) return json({}, 403);
    const doc = (name, fields) => ({ name: `projects/${PROJECT}/databases/(default)/documents/users/${uid}/${name}`, fields });
    if (path.endsWith('/categories')) {
      return json({ documents: [doc('categories/c1', encode({ name: '食費', type: 'expense', sortOrder: 1 }))] });
    }
    if (path.endsWith('/paymentMethods')) {
      return json({ documents: [doc('paymentMethods/p1', encode({ name: '現金', kind: 'cash', sortOrder: 1 }))] });
    }
    const { where, limit } = JSON.parse(init.body).structuredQuery;
    const [from, to] = where.compositeFilter.filters.map((f) => f.fieldFilter.value.stringValue);
    const rows = [...RECORDS[uid], ...Array(state.extraRows).fill({ ...RECORDS[uid][0], memo: '' })]
      .filter((r) => r.date >= from && r.date < to)
      .slice(0, limit)
      .map((r, i) => ({ document: doc(`transactions/t${i}`, encode(r)) }));
    return json(rows.length > 0 ? rows : [{ readTime: now().toISOString() }]);
  }
  const firestoreCalls = () => calls.filter((call) => call.url.startsWith('https://firestore.googleapis.com'));
  return { fetch, calls, firestoreCalls, state };
}

function setup(envOverrides = {}) {
  let time = Date.parse(START);
  const now = () => new Date(time);
  const d1 = createTestD1();
  const google = fakeGoogle({ now });
  const env = {
    DB: d1.db,
    FIREBASE_PROJECT_ID: PROJECT,
    FIREBASE_API_KEY: 'public-key',
    APP_ORIGINS: `${APP}, http://localhost:5173`,
    ...envOverrides,
  };
  let worker = createWorker({ fetch: google.fetch, now });

  /** アプリの画面から呼ぶ */
  async function app(method, path, { uid = 'alice', idToken = uid && idTokenFor(uid), origin = APP, body } = {}) {
    const headers = {};
    if (origin) headers.Origin = origin;
    if (idToken) headers.Authorization = `Bearer ${idToken}`;
    if (body) headers['Content-Type'] = 'application/json';
    const init = { method, headers, body: body && (typeof body === 'string' ? body : JSON.stringify(body)) };
    const response = await worker.fetch(new Request(`${SERVER}${path}`, init), env);
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text.startsWith('{') ? JSON.parse(text) : undefined };
  }
  async function connect(uid = 'alice', { canWrite = true, name = 'Claude' } = {}) {
    const { status, body, text } = await app('POST', '/connections', { uid, body: { name, canWrite, refreshToken: `refresh-${uid}` } });
    assert.equal(status, 201, text);
    return body;
  }
  /** AI エージェントから呼ぶ */
  async function mcp(token, method, params, { httpMethod = 'POST' } = {}) {
    const response = await worker.fetch(
      new Request(`${SERVER}/mcp`, {
        method: httpMethod,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: httpMethod === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) : undefined,
      }),
      env,
    );
    if (response.status !== 200) return { status: response.status, headers: response.headers };
    return { status: 200, result: (await response.json()).result };
  }
  async function callTool(token, name, args = {}) {
    const { status, result } = await mcp(token, 'tools/call', { name, arguments: args });
    assert.equal(status, 200);
    const { text } = result.content[0];
    return result.isError ? { error: text } : { output: JSON.parse(text) };
  }
  return {
    d1,
    google,
    env,
    app,
    connect,
    mcp,
    callTool,
    advance: (ms) => {
      time += ms;
    },
    /** 別の isolate で動いたときのように、メモリに置いたものを捨てる */
    restart: () => {
      worker = createWorker({ fetch: google.fetch, now });
    },
  };
}

const HOUR = 60 * 60 * 1000;

describe('合言葉', () => {
  test('毎回違い、決まった形をしている', () => {
    const tokens = new Set(Array.from({ length: 200 }, createToken));
    assert.equal(tokens.size, 200);
    for (const token of tokens) assert.match(token, /^kakeibo(-[a-hjkmnp-z2-9]{4}){8}$/);
    assert.ok([...tokens].every(isToken));
    const [token] = tokens;
    for (const other of [undefined, '', `${token}x`, token.slice(1), token.toUpperCase(), token.replace('kakeibo', 'other')]) {
      assert.equal(isToken(other), false, String(other));
    }
  });

  test('同じ合言葉と持ち主でないと、暗号化したものを元に戻せない', async () => {
    const [token, other] = [createToken(), createToken()];
    const sealed = await seal(token, 'id:alice', 'refresh-token');
    assert.equal(await unseal(token, 'id:alice', sealed), 'refresh-token');
    assert.notEqual(await seal(token, 'id:alice', 'refresh-token'), sealed);
    await assert.rejects(unseal(other, 'id:alice', sealed));
    await assert.rejects(unseal(token, 'id:bob', sealed));
  });
});

describe('つながりを作る・解除する (アプリの画面から)', () => {
  test('作ったときだけ合言葉を返し、サーバーには合言葉もリフレッシュトークンもそのまま残さない', async () => {
    const { app, connect, d1 } = setup();
    const { token, connection } = await connect('alice', { name: ' Claude ', canWrite: true });
    assert.ok(isToken(token));
    assert.deepEqual({ ...connection, id: undefined }, {
      id: undefined,
      name: 'Claude',
      canWrite: true,
      createdAt: new Date(START).toISOString(),
      lastUsedAt: null,
    });

    const { status, body, headers } = await app('GET', '/connections');
    assert.equal(status, 200);
    assert.deepEqual(body, { connections: [connection] });
    assert.equal(headers.get('Cache-Control'), 'no-store');

    const stored = JSON.stringify(d1.rows('connections'));
    assert.ok(stored.includes('"uid":"alice"'));
    for (const secret of [token, 'refresh-alice', Buffer.from('refresh-alice').toString('base64')]) {
      assert.equal(stored.includes(secret), false, secret);
    }
  });

  test('アプリの画面からだけ呼べる', async () => {
    const { app, google } = setup();
    for (const origin of [null, 'https://evil.example', `${APP}.evil.example`, 'null']) {
      const { status, headers } = await app('GET', '/connections', { origin });
      assert.equal(status, 403, String(origin));
      assert.equal(headers.get('Access-Control-Allow-Origin'), null);
    }
    assert.equal(google.calls.length, 0);

    for (const origin of [APP, 'http://localhost:5173']) {
      const preflight = await app('OPTIONS', '/connections', { origin, uid: null });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), origin);
      assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /Authorization/);
      assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /DELETE/);
      // エラーのときも、画面が理由を読めるようにする
      const denied = await app('GET', '/connections', { origin, uid: null });
      assert.equal(denied.headers.get('Access-Control-Allow-Origin'), origin);
    }
  });

  test('ログインを確かめられないときは、何もしない', async () => {
    const { app, google, d1 } = setup();
    const body = { name: 'Claude', canWrite: true, refreshToken: 'refresh-alice' };
    const cases = [
      [{ uid: null }, 401],
      [{ idToken: 'forged' }, 401],
      [{ idToken: idTokenFor('alice', { provider: 'anonymous' }) }, 401],
      [{ idToken: idTokenFor('alice', { aud: 'other-project' }) }, 401],
    ];
    for (const [options, status] of cases) {
      const response = await app('POST', '/connections', { ...options, body });
      assert.equal(response.status, status);
      assert.match(response.body.error, /ログイン/);
    }
    google.state.lookupError = () => authError('USER_DISABLED');
    assert.equal((await app('GET', '/connections')).status, 403);
    google.state.lookupError = () => authError('API key not valid. secret detail', 400);
    const unavailable = await app('GET', '/connections');
    assert.equal(unavailable.status, 503);
    assert.doesNotMatch(unavailable.text, /secret detail/);
    assert.equal(d1.rows('connections').length, 0);
  });

  test('ほかの人・使えないリフレッシュトークンではつながない', async () => {
    const { app, google, d1 } = setup();
    for (const refreshToken of ['refresh-bob', 'unknown']) {
      const { status } = await app('POST', '/connections', { body: { name: 'Claude', canWrite: true, refreshToken } });
      assert.equal(status, 401, refreshToken);
    }
    google.state.provider = 'anonymous';
    const { status } = await app('POST', '/connections', { body: { name: 'Claude', canWrite: true, refreshToken: 'refresh-alice' } });
    assert.equal(status, 401);
    assert.equal(d1.rows('connections').length, 0);
  });

  test('送られた内容が正しくなければ断る', async () => {
    const { app, d1 } = setup();
    const valid = { name: 'Claude', canWrite: true, refreshToken: 'refresh-alice' };
    const cases = [
      ['{', 400],
      ['[]', 400],
      [{ ...valid, name: ' ' }, 400],
      [{ ...valid, name: 'あ'.repeat(51) }, 400],
      [{ ...valid, canWrite: 'yes' }, 400],
      [{ ...valid, refreshToken: 1 }, 400],
      [{ ...valid, extra: 'x'.repeat(20000) }, 413],
    ];
    for (const [body, status] of cases) assert.equal((await app('POST', '/connections', { body })).status, status);
    assert.equal((await app('PUT', '/connections', { body: valid })).status, 405);
    assert.equal(d1.rows('connections').length, 0);
  });

  test('1 人が作れる数に上限があり、同時に作っても超えない', async () => {
    const { app, connect, d1 } = setup();
    await connect('bob');
    const body = { name: 'Claude', canWrite: true, refreshToken: 'refresh-alice' };
    const results = await Promise.all(Array.from({ length: MAX_CONNECTIONS + 2 }, () => app('POST', '/connections', { body })));
    assert.equal(results.filter((r) => r.status === 201).length, MAX_CONNECTIONS);
    const refused = results.filter((r) => r.status !== 201);
    assert.ok(refused.every((r) => r.status === 409 && /5 件まで/.test(r.body.error)));
    assert.equal(d1.rows('connections').length, MAX_CONNECTIONS + 1);
  });

  test('解除できるのは本人だけで、解除した合言葉はすぐに使えなくなる', async () => {
    const { app, connect, mcp } = setup();
    const alice = await connect('alice');
    const bob = await connect('bob');
    assert.equal((await mcp(alice.token, 'ping')).status, 200);

    assert.equal((await app('DELETE', `/connections/${alice.connection.id}`, { uid: 'bob' })).status, 404);
    assert.deepEqual((await app('GET', '/connections', { uid: 'bob' })).body.connections, [bob.connection]);
    assert.equal((await mcp(alice.token, 'ping')).status, 200);

    assert.equal((await app('DELETE', `/connections/${alice.connection.id}`)).status, 204);
    assert.equal((await mcp(alice.token, 'ping')).status, 401);
    assert.equal((await mcp(bob.token, 'ping')).status, 200);
    assert.equal((await app('DELETE', `/connections/${alice.connection.id}`)).status, 404);
  });

  test('すべて解除すると、その人について保存したものが残らない', async () => {
    const { app, connect, callTool, mcp, d1 } = setup();
    const first = await connect('alice');
    const second = await connect('alice', { name: 'Muse' });
    const bob = await connect('bob');
    for (const { token } of [first, bob]) await callTool(token, 'get_month_summary');
    assert.equal((await app('DELETE', '/connections')).status, 204);
    for (const { token } of [first, second]) assert.equal((await mcp(token, 'ping')).status, 401);
    for (const table of ['connections', 'daily_usage']) {
      assert.deepEqual(d1.rows(table).map((row) => row.uid), ['bob'], table);
    }
  });
});

describe('AI エージェントとのやり取り', () => {
  test('合言葉が無い・違うときは 401。形が違うものではデータベースも読まない', async () => {
    const { mcp, d1, connect } = setup();
    const { token } = await connect();
    const before = d1.queryCount();
    for (const wrong of [undefined, 'x', `${token}x`, 'Bearer']) {
      const { status, headers } = await mcp(wrong, 'ping');
      assert.equal(status, 401);
      assert.equal(headers.get('WWW-Authenticate'), 'Bearer');
    }
    assert.equal(d1.queryCount(), before);
    assert.equal((await mcp(createToken(), 'ping')).status, 401);
    assert.equal((await mcp(token, 'ping', {}, { httpMethod: 'GET' })).status, 405);
  });

  test('書き込みを許したつながりだけに、書き込みのツールを出す', async () => {
    const { connect, mcp, callTool, google } = setup();
    const writable = await connect('alice', { canWrite: true });
    const readOnly = await connect('alice', { canWrite: false });
    const names = async (token) => (await mcp(token, 'tools/list')).result.tools.map((tool) => tool.name);
    assert.deepEqual((await names(writable.token)).slice(3), ['list_entry_options', 'add_transaction', 'update_transaction']);
    assert.deepEqual(await names(readOnly.token), ['get_month_summary', 'list_transactions', 'get_monthly_trend']);
    assert.match((await mcp(readOnly.token, 'initialize')).result.instructions, /読むだけ/);
    assert.equal(google.firestoreCalls().length, 0);

    const LUNCH = { type: 'expense', amount: 800, category: '食費', paymentMethod: '現金' };
    assert.equal((await mcp(readOnly.token, 'tools/call', { name: 'add_transaction', arguments: LUNCH })).result, undefined);
    const { output } = await callTool(writable.token, 'add_transaction', LUNCH);
    assert.equal(output.added.date, '2026-12-11');
    const commits = google.firestoreCalls().filter((call) => call.url === `${DOCUMENTS}:commit?prettyPrint=false`);
    assert.equal(commits.length, 1);
  });

  test('それぞれの人の家計簿を、本人の ID トークンで読む', async () => {
    const { connect, callTool, google } = setup();
    const [alice, bob] = [await connect('alice'), await connect('bob')];
    const memos = async (token) => (await callTool(token, 'list_transactions')).output.transactions.map((t) => t.memo);
    assert.deepEqual(await memos(alice.token), ['アリスのランチ']);
    assert.deepEqual(await memos(bob.token), ['ボブの秘密']);
    assert.deepEqual(await memos(alice.token), ['アリスのランチ']);
    for (const { url, init } of google.firestoreCalls()) {
      const uid = uidOf(init.headers.Authorization.replace('Bearer ', ''));
      assert.ok(url.startsWith(`${DOCUMENTS}/users/${uid}`), url);
    }
    // API キーのウェブサイトの制限に合うよう、アプリのアドレスを名乗る
    for (const { url, init } of google.calls.filter((call) => /securetoken|identitytoolkit/.test(call.url))) {
      assert.equal(init.headers.Referer, `${APP}/`);
      assert.equal(new URL(url).searchParams.get('key'), 'public-key');
    }
  });

  test('ID トークンは切れるまで使い回し、同時に読むときも 1 回だけ替える', async () => {
    const { connect, callTool, google, advance, restart } = setup();
    const { token } = await connect();
    google.state.refreshCount = 0;
    await callTool(token, 'get_month_summary');
    await callTool(token, 'get_month_summary');
    assert.equal(google.state.refreshCount, 1);
    advance(HOUR);
    await callTool(token, 'get_month_summary');
    assert.equal(google.state.refreshCount, 2);
    restart();
    await callTool(token, 'get_month_summary');
    assert.equal(google.state.refreshCount, 3);
  });

  test('Google が新しいリフレッシュトークンを返したら、保存し直して使い続ける', async () => {
    const { connect, callTool, google, restart } = setup();
    const { token } = await connect();
    google.state.rotateTo = 'refresh-alice-2';
    assert.ok((await callTool(token, 'get_month_summary')).output);
    google.state.sessions = { 'refresh-alice-2': 'alice' };
    restart();
    assert.ok((await callTool(token, 'get_month_summary')).output);
  });

  test('ログインが使えなくなったら、つなぎ直すよう伝える', async () => {
    const { connect, callTool, google, d1 } = setup();
    const { token } = await connect();
    const cases = [
      [() => authError('TOKEN_EXPIRED'), /AI 連携.*つなぎ直す/],
      [() => authError('USER_NOT_FOUND'), /AI 連携.*つなぎ直す/],
      [() => authError('USER_DISABLED'), /アカウントは、今は使えなく/],
      [() => authError('API key not valid. secret detail'), /しばらくしてから/],
      [() => json({}, 503), /しばらくしてから/],
      [() => Promise.reject(new TypeError('fetch failed')), /しばらくしてから/],
    ];
    for (const [refreshError, message] of cases) {
      google.state.refreshError = refreshError;
      const { error } = await callTool(token, 'get_month_summary');
      assert.match(error, message);
      assert.doesNotMatch(error, /secret detail/);
    }
    // リフレッシュトークンが別の人のものを指していても、その人の記録は読まない
    google.state.refreshError = undefined;
    google.state.sessions['refresh-alice'] = 'bob';
    assert.match((await callTool(token, 'get_month_summary')).error, /つなぎ直す/);
    assert.equal(google.firestoreCalls().length, 0);
    assert.equal(d1.rows('connections').length, 1);
  });

  test('最後に使った日時を残す', async () => {
    const { app, connect, mcp, advance } = setup();
    const { token } = await connect();
    const lastUsed = async () => (await app('GET', '/connections')).body.connections[0].lastUsedAt;
    await mcp(token, 'ping');
    assert.equal(await lastUsed(), '2026-12-11T03:00:00.000Z');
    advance(5 * 60 * 1000);
    await mcp(token, 'ping');
    assert.equal(await lastUsed(), '2026-12-11T03:00:00.000Z');
    advance(5 * 60 * 1000);
    await mcp(token, 'ping');
    assert.equal(await lastUsed(), '2026-12-11T03:10:00.000Z');
  });
});

describe('1 日の上限', () => {
  const LUNCH = { type: 'expense', amount: 800, category: '食費', paymentMethod: '現金' };

  test('読み書きした件数を、利用者ごとに数える', async () => {
    const { connect, callTool, d1 } = setup();
    const [first, second, bob] = [await connect('alice'), await connect('alice'), await connect('bob')];
    await callTool(first.token, 'list_transactions'); // 記録 1・カテゴリ 1・支払い方法 1
    await callTool(second.token, 'get_monthly_trend'); // 記録 1
    await callTool(bob.token, 'add_transaction', LUNCH); // カテゴリ 1・支払い方法 1・その日の記録 (0 件でも 1)
    const usage = Object.fromEntries(d1.rows('daily_usage').map((row) => [row.uid, { ...row }]));
    assert.deepEqual(usage, {
      alice: { uid: 'alice', day: '2026-12-10', reads: 4, writes: 0 },
      bob: { uid: 'bob', day: '2026-12-10', reads: 3, writes: 1 },
    });
  });

  test('読み切れないときは途中までの合計を答えず、上限に達したら次の日まで読まない', async () => {
    const { connect, callTool, google, advance, d1 } = setup();
    const { token } = await connect();
    const bob = await connect('bob');
    google.state.extraRows = DAILY_LIMITS.reads + 100;
    assert.match((await callTool(token, 'get_monthly_trend')).error, /読み切れません/);
    const [{ reads }] = d1.rows('daily_usage');
    assert.ok(reads <= DAILY_LIMITS.reads + 1, `読みすぎている: ${reads}`);

    google.state.extraRows = 0;
    const before = google.firestoreCalls().length;
    assert.match((await callTool(token, 'get_monthly_trend')).error, /上限に達しました/);
    assert.equal(google.firestoreCalls().length, before);
    assert.ok((await callTool(bob.token, 'get_monthly_trend')).output, 'ほかの人は使える');

    advance(24 * HOUR);
    assert.ok((await callTool(token, 'get_monthly_trend')).output);
    assert.equal(d1.rows('daily_usage').find((row) => row.uid === 'alice').reads, 1);
  });

  test('追加・訂正の上限に達したら、書き込まない', async () => {
    const { connect, callTool, google } = setup();
    const { token } = await connect();
    const commits = () => google.firestoreCalls().filter((call) => call.url.includes(':commit')).length;
    for (let i = 0; i < DAILY_LIMITS.writes; i += 1) {
      assert.ok((await callTool(token, 'add_transaction', LUNCH)).output, String(i));
    }
    assert.match((await callTool(token, 'add_transaction', LUNCH)).error, /200 件.*上限/);
    assert.equal(commits(), DAILY_LIMITS.writes);
    assert.ok((await callTool(token, 'get_month_summary')).output, '読むことはできる');
  });

  test('件数を残せなくても、済んだ書き込みを失敗とは伝えない', async (t) => {
    const { connect, callTool, env } = setup();
    const { token } = await connect();
    t.mock.method(console, 'error', () => {});
    env.DB = { ...env.DB, batch: () => Promise.reject(new Error('D1_ERROR')) };
    assert.ok((await callTool(token, 'add_transaction', LUNCH)).output.added);
  });

  test('日は、Firestore の無料枠と同じ太平洋時間で切り替わる', () => {
    // 冬は日本時間の 17 時、夏は 16 時
    assert.equal(usageDay(new Date('2026-12-11T07:59:59Z')), '2026-12-10');
    assert.equal(usageDay(new Date('2026-12-11T08:00:00Z')), '2026-12-11');
    assert.equal(usageDay(new Date('2026-07-11T06:59:59Z')), '2026-07-10');
    assert.equal(usageDay(new Date('2026-07-11T07:00:00Z')), '2026-07-11');
  });
});

describe('サーバーの設定', () => {
  test('足りないときは、すべて断る', async () => {
    for (const key of ['DB', 'FIREBASE_PROJECT_ID', 'FIREBASE_API_KEY', 'APP_ORIGINS']) {
      const { app, mcp } = setup({ [key]: undefined });
      assert.equal((await app('GET', '/connections')).status, 503, key);
      assert.equal((await mcp(createToken(), 'ping')).status, 503, key);
    }
  });

  test('ほかの場所は 404', async () => {
    const { app } = setup();
    for (const path of ['/', '/mcp/x', '/connections/', '/connections/x', '/connections/../mcp/y']) {
      assert.equal((await app('GET', path)).status, 404, path);
    }
  });

  test('データベースが使えないときは 503 で、理由を見せない', async (t) => {
    const { app, mcp, env } = setup();
    t.mock.method(console, 'error', () => {});
    env.DB = { prepare: () => { throw new Error('secret detail'); } };
    assert.equal((await mcp(createToken(), 'ping')).status, 503);
    const { status, text } = await app('GET', '/connections');
    assert.equal(status, 500);
    assert.doesNotMatch(text, /secret detail/);
  });

  test('エミュレーターの設定は、実在するプロジェクトでは効かない', async () => {
    const real = setup({ USE_EMULATORS: 'true' });
    await real.app('GET', '/connections');
    assert.ok(real.google.calls.every((call) => call.url.startsWith('https://')));

    const demo = setup({ USE_EMULATORS: 'true', FIREBASE_PROJECT_ID: 'demo-kakeibo' });
    await demo.app('GET', '/connections');
    assert.ok(demo.google.calls.length > 0);
    assert.ok(demo.google.calls.every((call) => call.url.startsWith('http://127.0.0.1:9099/')));
  });
});
