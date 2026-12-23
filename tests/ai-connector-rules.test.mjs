// 一般用の MCP サーバー (muse-connector/src/general/) が、利用者本人の権限だけで動くことのテスト。
// 本物の firestore.rules をエミュレーター上で動かして確かめる: npm run test:rules
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { createMockUserToken } from '@firebase/util';
import { doc, getDoc, setDoc, setLogLevel } from 'firebase/firestore';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, beforeEach, describe, test } from 'node:test';
import { createWorker } from '../muse-connector/src/general/index.js';
import { createMeter } from '../muse-connector/src/general/limits.js';
import { createUserSource } from '../muse-connector/src/general/user-source.js';
import { createTools } from '../muse-connector/src/tools.js';
import { createTestD1 } from './helpers/d1.mjs';

setLogLevel('silent');

const PROJECT = 'demo-kakeibo';
const APP = 'http://localhost:5173';
const SERVER = 'https://kakeibo-ai.example.workers.dev';
const env = await initializeTestEnvironment({
  projectId: PROJECT,
  firestore: { rules: readFileSync('firestore.rules', 'utf8') },
});
const EMULATOR = `http://${process.env.FIRESTORE_EMULATOR_HOST}`;

const idTokenFor = (uid, provider = 'google.com') =>
  createMockUserToken({ sub: uid, firebase: { sign_in_provider: provider, identities: {} } }, PROJECT);

/** ログインの確かめだけを真似て、Firestore は本物のルールが動くエミュレーターへ送る */
async function emulatorFetch(url, init) {
  if (url.includes('securetoken.googleapis.com')) {
    const uid = new URLSearchParams(init.body).get('refresh_token').replace('refresh-', '');
    return Response.json({ id_token: idTokenFor(uid), refresh_token: `refresh-${uid}`, expires_in: '3600', user_id: uid });
  }
  if (url.includes('identitytoolkit.googleapis.com')) {
    const { sub } = JSON.parse(Buffer.from(JSON.parse(init.body).idToken.split('.')[1], 'base64url').toString('utf8'));
    return Response.json({ users: [{ localId: sub }] });
  }
  return fetch(url.replace(/^(https:\/\/firestore\.googleapis\.com|http:\/\/127\.0\.0\.1:8080)/, EMULATOR), init);
}

const firestoreOf = (uid) =>
  env.authenticatedContext(uid, { firebase: { sign_in_provider: 'google.com', identities: {} } }).firestore();
const refOf = (uid, name, id) => doc(firestoreOf(uid), 'users', uid, name, id);

const TODAY = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
const transaction = (memo) => ({
  type: 'expense',
  date: TODAY,
  amount: 1000,
  categoryId: 'cat-food',
  paymentMethodId: 'pm-cash',
  memo,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
});

beforeEach(async () => {
  await env.clearFirestore();
  for (const uid of ['alice', 'bob']) {
    await setDoc(doc(firestoreOf(uid), 'users', uid), { createdAt: '2026-10-01T00:00:00.000Z' });
    await setDoc(refOf(uid, 'categories', 'cat-food'), { name: '食費', type: 'expense', color: '#e8743b', sortOrder: 1 });
    await setDoc(refOf(uid, 'paymentMethods', 'pm-cash'), { name: '現金', kind: 'cash', sortOrder: 1 });
    await setDoc(refOf(uid, 'transactions', 'shared-id'), transaction(`${uid} の記録`));
  }
});
after(() => env.cleanup());

describe('一般用のサーバーとデータベースのルール', () => {
  test('アプリからつないだ人が、自分の記録だけを読み、追加・訂正できる', async () => {
    const worker = createWorker({ fetch: emulatorFetch });
    const workerEnv = {
      DB: createTestD1().db,
      FIREBASE_PROJECT_ID: PROJECT,
      FIREBASE_API_KEY: 'demo',
      APP_ORIGINS: APP,
    };
    const created = await worker.fetch(
      new Request(`${SERVER}/connections`, {
        method: 'POST',
        headers: { Origin: APP, Authorization: `Bearer ${idTokenFor('alice')}` },
        body: JSON.stringify({ name: 'Claude', canWrite: true, refreshToken: 'refresh-alice' }),
      }),
      workerEnv,
    );
    assert.equal(created.status, 201);
    const { token } = await created.json();
    async function callTool(name, args) {
      const response = await worker.fetch(
        new Request(`${SERVER}/mcp`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        }),
        workerEnv,
      );
      const { result } = await response.json();
      assert.notEqual(result.isError, true, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }

    const { transactions } = await callTool('list_transactions', {});
    assert.deepEqual(transactions.map((t) => t.memo), ['alice の記録']);

    const { added } = await callTool('add_transaction', { type: 'expense', amount: 800, category: '食費', paymentMethod: '現金', memo: 'ランチ' });
    assert.equal((await getDoc(refOf('alice', 'transactions', added.id))).data().memo, 'ランチ');

    // 同じ ID の記録がほかの人にあっても、変わるのは自分の記録だけ
    await callTool('update_transaction', { id: 'shared-id', amount: 1500, memo: '' });
    const mine = (await getDoc(refOf('alice', 'transactions', 'shared-id'))).data();
    assert.equal(mine.amount, 1500);
    assert.equal('memo' in mine, false);
    assert.deepEqual((await getDoc(refOf('bob', 'transactions', 'shared-id'))).data(), transaction('bob の記録'));
  });

  test('サーバーが読む相手を取り違えても、本人でなければルールが断る', async () => {
    /** 正しい確認をすべて素通りし、idToken の持ち主とは別の uid を読み書きしようとするサーバー */
    const confusedTools = (uid, idToken) =>
      createTools(
        createUserSource({
          connection: { id: 'x', uid, canWrite: true, openRefreshToken: async () => 'refresh' },
          token: 'unused',
          session: { cache: {} },
          config: { projectId: PROJECT, emulators: false },
          store: {},
          firebaseAuth: { refresh: async () => ({ uid, idToken, refreshToken: 'refresh', expiresInSeconds: 3600 }) },
          meter: createMeter({ reads: 0, writes: 0 }),
          fetch: emulatorFetch,
          now: () => new Date(),
        }),
      );
    const run = (tools, name, args) => tools.find((tool) => tool.name === name).run(args);

    // 確かめ方が正しいこと: 本人の ID トークンなら読める
    const own = await run(confusedTools('bob', idTokenFor('bob')), 'list_transactions', {});
    assert.equal(own.transactions.length, 1);

    for (const idToken of [idTokenFor('alice'), idTokenFor('bob', 'custom')]) {
      const tools = confusedTools('bob', idToken);
      await assert.rejects(run(tools, 'list_transactions', {}), /応答 403/);
      await assert.rejects(run(tools, 'get_monthly_trend', {}), /応答 403/);
      await assert.rejects(run(tools, 'update_transaction', { id: 'shared-id', amount: 1 }), /応答 403/);
    }
    assert.deepEqual((await getDoc(refOf('bob', 'transactions', 'shared-id'))).data(), transaction('bob の記録'));

    // 名前を読めたあとの書き込みだけを試しても、同じく断られる
    const { writer } = createUserSource({
      connection: { id: 'x', uid: 'bob', canWrite: true, openRefreshToken: async () => 'refresh' },
      token: 'unused',
      session: { cache: { options: { uid: 'bob', categories: [], paymentMethods: [], expiresAt: Infinity } } },
      config: { projectId: PROJECT, emulators: false },
      store: {},
      firebaseAuth: { refresh: async () => ({ uid: 'bob', idToken: idTokenFor('alice'), refreshToken: 'refresh', expiresInSeconds: 3600 }) },
      meter: createMeter({ reads: 0, writes: 0 }),
      fetch: emulatorFetch,
      now: () => new Date(),
    });
    await assert.rejects(
      writer.addTransaction({ type: 'expense', date: TODAY, amount: 1, categoryId: 'cat-food', paymentMethodId: 'pm-cash' }),
      /書き込めませんでした.*応答 403/,
    );
  });
});
