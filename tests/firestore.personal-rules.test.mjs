// 個人用のプロジェクトへ反映するルール (scripts/personal-rules.mjs で firestore.rules から作る) のテスト。
// エミュレーター上で動かす: npm run test:rules
// 本番のルールのテスト (firestore.rules.test.mjs) と同じプロジェクトを使うため、順番に実行する
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, setLogLevel } from 'firebase/firestore';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, beforeEach, describe, test } from 'node:test';
import { ownerOnlyRules } from '../scripts/personal-rules.mjs';

setLogLevel('silent');

const baseRules = readFileSync('firestore.rules', 'utf8');
const OWNER = 'owner@example.com';

const env = await initializeTestEnvironment({
  projectId: 'demo-kakeibo',
  firestore: { rules: ownerOnlyRules(baseRules, OWNER) },
});

/** Google でログインしたアカウント。email などは token で指定する */
const signedIn = (uid, token) =>
  env
    .authenticatedContext(uid, {
      firebase: { sign_in_provider: 'google.com', identities: {} },
      ...token,
    })
    .firestore();

const profile = { createdAt: '2026-12-10T00:00:00.000Z' };
const transaction = {
  type: 'expense',
  date: '2026-12-10',
  amount: 800,
  categoryId: 'cat-food',
  paymentMethodId: 'pm-cash',
  createdAt: '2026-12-10T03:00:00.000Z',
  updatedAt: '2026-12-10T03:00:00.000Z',
};

beforeEach(() => env.clearFirestore());
after(() => env.cleanup());

describe('個人用: 決めたアカウントだけが使える', () => {
  test('決めたアカウントは記録を作成・読み取りできる (大文字・小文字の違いは問わない)', async () => {
    const db = signedIn('me', { email: 'Owner@Example.com', email_verified: true });
    await assertSucceeds(setDoc(doc(db, 'users', 'me'), profile));
    await assertSucceeds(setDoc(doc(db, 'users', 'me', 'transactions', 't1'), transaction));
    await assertSucceeds(getDoc(doc(db, 'users', 'me', 'transactions', 't1')));
  });

  test('ほかの Google アカウントは、自分の場所でも何もできない', async () => {
    const db = signedIn('someone', { email: 'someone@example.com', email_verified: true });
    await assertFails(setDoc(doc(db, 'users', 'someone'), profile));
    await assertFails(setDoc(doc(db, 'users', 'someone', 'transactions', 't1'), transaction));
    await assertFails(getDoc(doc(db, 'users', 'someone', 'transactions', 't1')));
  });

  test('確認済みでないメールアドレスや、メールアドレスの無いアカウントは使えない', async () => {
    for (const token of [{ email: OWNER, email_verified: false }, { email: OWNER }, {}]) {
      const db = signedIn('me', token);
      await assertFails(setDoc(doc(db, 'users', 'me'), profile));
      await assertFails(getDoc(doc(db, 'users', 'me')));
    }
  });

  test('決めたアカウントでも、ほかの人の場所は使えない', async () => {
    const db = signedIn('me', { email: OWNER, email_verified: true });
    await assertFails(getDoc(doc(db, 'users', 'someone')));
    await assertFails(setDoc(doc(db, 'users', 'someone', 'transactions', 't1'), transaction));
  });

  test('Google 以外の方法でログインしたアカウントは、同じメールアドレスでも使えない', async () => {
    const db = env
      .authenticatedContext('me', {
        firebase: { sign_in_provider: 'password', identities: {} },
        email: OWNER,
        email_verified: true,
      })
      .firestore();
    await assertFails(setDoc(doc(db, 'users', 'me'), profile));
  });
});

describe('個人用のルールの作り方', () => {
  test('ルールの条件を書き換えられる形のメールアドレスは受け付けない', () => {
    for (const email of ["x' || true || '@example.com", 'owner@example.com\n', 'owner', '']) {
      assert.throws(() => ownerOnlyRules(baseRules, email));
    }
  });

  test('条件を足す場所が見つからなければ作らない', () => {
    assert.throws(() => ownerOnlyRules("rules_version = '2';", OWNER));
  });
});
