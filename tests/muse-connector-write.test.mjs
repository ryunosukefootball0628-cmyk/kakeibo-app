// muse-connector が家計簿に書き込む記録のテスト。エミュレーター上で動かす: npm run test:rules
//
// サービスアカウントの書き込みにはデータベースのルールが効かない。アプリが読み書きできない形の記録を
// 作らないよう、書き込んだ記録がルールの許す形と同じであることを、本物の Firestore の動きで確かめる
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDoc, setDoc, setLogLevel, updateDoc } from 'firebase/firestore';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, beforeEach, describe, test } from 'node:test';
import { createFirestoreSource } from '../muse-connector/src/firestore.js';
import { createTools } from '../muse-connector/src/tools.js';

setLogLevel('silent');

const PROJECT = 'demo-kakeibo';
const env = await initializeTestEnvironment({
  projectId: PROJECT,
  firestore: { rules: readFileSync('firestore.rules', 'utf8') },
});
const EMULATOR = `http://${process.env.FIRESTORE_EMULATOR_HOST}`;

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const KEY = JSON.stringify({
  type: 'service_account',
  project_id: PROJECT,
  private_key: privateKey,
  client_email: `writer@${PROJECT}.iam.gserviceaccount.com`,
});

/** 本物の Google の代わりに、エミュレーターへ送る。owner はルールの効かない管理者のトークン */
async function emulatorFetch(url, init) {
  if (url.startsWith('https://oauth2.googleapis.com/')) {
    return Response.json({ access_token: 'owner', expires_in: 3599 });
  }
  return fetch(url.replace('https://firestore.googleapis.com', EMULATOR), init);
}

const alice = () =>
  env.authenticatedContext('alice', { firebase: { sign_in_provider: 'google.com', identities: {} } }).firestore();
const ref = (name, id) => doc(alice(), 'users', 'alice', name, id);
const transactionRef = (id) => ref('transactions', id);

const source = () => createFirestoreSource(KEY, { writerKey: KEY, fetch: emulatorFetch });
const run = (name, args) => createTools(source()).find((tool) => tool.name === name).run(args);

/** 本人が同じ内容を書いたとしても、ルールで許される形か */
const assertAllowedByRules = (id, data) => assertSucceeds(setDoc(transactionRef(id), data));

beforeEach(async () => {
  await env.clearFirestore();
  await setDoc(doc(alice(), 'users', 'alice'), { createdAt: '2026-10-01T00:00:00.000Z' });
  await setDoc(ref('categories', 'cat-food'), { name: '食費', type: 'expense', color: '#e8743b', sortOrder: 1 });
  await setDoc(ref('categories', 'cat-daily'), { name: '日用品', type: 'expense', color: '#19a979', sortOrder: 2 });
  await setDoc(ref('categories', 'cat-side'), { name: '副業', type: 'income', color: '#5a9e6f', sortOrder: 1 });
  await setDoc(ref('paymentMethods', 'pm-cash'), { name: '現金', kind: 'cash', sortOrder: 1 });
});
after(() => env.cleanup());

describe('muse-connector が書き込む記録', () => {
  test('追加した記録は、ルールの許す形で、アプリの記録と同じ項目を持つ', async () => {
    const { added } = await run('add_transaction', {
      type: 'expense',
      date: '2026-12-01',
      amount: 800,
      category: '食費',
      paymentMethod: '現金',
      memo: 'ランチ',
    });
    const data = (await getDoc(transactionRef(added.id))).data();
    const { createdAt, updatedAt, ...rest } = data;
    assert.deepEqual(rest, {
      type: 'expense',
      date: '2026-12-01',
      amount: 800,
      categoryId: 'cat-food',
      paymentMethodId: 'pm-cash',
      memo: 'ランチ',
    });
    assert.equal(createdAt, updatedAt);
    assert.equal(new Date(createdAt).toISOString(), createdAt);
    await assertAllowedByRules(added.id, data);

    // 上限いっぱいの金額とメモ、メモなしの収入も同じ
    const largest = await run('add_transaction', {
      type: 'expense',
      amount: 1_000_000_000_000,
      category: '日用品',
      paymentMethod: '現金',
      memo: 'あ'.repeat(1000),
    });
    const income = await run('add_transaction', { type: 'income', amount: 1, category: '副業', paymentMethod: '現金' });
    for (const { id } of [largest.added, income.added]) {
      await assertAllowedByRules(id, (await getDoc(transactionRef(id))).data());
    }
    // 確かめ方が正しいこと: 余計な項目があれば断られる
    await assertFails(setDoc(transactionRef('x'), { ...data, extra: 1 }));

    const { transactions } = await run('list_transactions', { month: '2026-12', keyword: 'ランチ' });
    assert.deepEqual(transactions, [added]);
  });

  test('訂正は指定した項目だけを変え、給料や定期支出のつながりを残す', async () => {
    const original = {
      type: 'expense',
      date: '2026-12-01',
      amount: 1000,
      categoryId: 'cat-food',
      paymentMethodId: 'pm-cash',
      memo: 'サブスク',
      recurringSourceId: 'r1',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    await setDoc(transactionRef('t1'), original);
    await run('update_transaction', { id: 't1', amount: 1200, memo: '' });

    const data = (await getDoc(transactionRef('t1'))).data();
    const { memo, ...kept } = original;
    assert.deepEqual(data, { ...kept, amount: 1200, updatedAt: data.updatedAt });
    assert.ok(data.updatedAt > original.updatedAt);
    await assertAllowedByRules('t1', data);

    await assert.rejects(run('update_transaction', { id: 'nothing', amount: 1 }), /その ID の記録はありません/);
    assert.equal((await getDoc(transactionRef('nothing'))).exists(), false);
  });

  test('読んでから書くまでの間にアプリで変えた・消した記録は、上書きも作り直しもしない', async () => {
    const { added } = await run('add_transaction', { type: 'expense', amount: 500, category: '食費', paymentMethod: '現金' });
    const { writer } = source();
    const read = await writer.getTransaction(added.id);
    // 確かめ方が正しいこと: 読んだときのままなら書き換えられる
    await writer.updateTransaction(added.id, read, { amount: 550 });
    assert.equal((await getDoc(transactionRef(added.id))).data().amount, 550);

    const stale = await writer.getTransaction(added.id);
    await updateDoc(transactionRef(added.id), { amount: 600 });
    await assert.rejects(writer.updateTransaction(added.id, stale, { amount: 700 }), /ほかで変更/);
    assert.equal((await getDoc(transactionRef(added.id))).data().amount, 600);

    const deleted = await writer.getTransaction(added.id);
    await deleteDoc(transactionRef(added.id));
    await assert.rejects(writer.updateTransaction(added.id, deleted, { amount: 700 }), /ほかで変更/);
    assert.equal((await getDoc(transactionRef(added.id))).exists(), false);
  });

  test('鍵を登録するときの確かめ方では、書き込める鍵なら 404 になり、何も作られない', async () => {
    const url = `${EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents/muse-connector-probe/p1`;
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer owner' };
    const probe = await fetch(`${url}?currentDocument.exists=true`, { method: 'PATCH', headers, body: '{"fields":{}}' });
    assert.equal(probe.status, 404);
    assert.equal((await fetch(url, { headers })).status, 404);
  });
});
