// Muse 用のサーバー (muse-connector) に、個人用の家計簿を使うためのサービスアカウントの鍵を登録する。
// 読むための鍵:       npm run muse:firestore -- <ダウンロードした鍵の JSON ファイル>
// 書き込むための鍵:   npm run muse:firestore-writer -- <ダウンロードした鍵の JSON ファイル>
//
// 書き込むための鍵は任意で、登録すると、記録を追加・訂正するツールが使えるようになる。
//
// 登録する前に次のことを確かめ、どれかが違えば登録しない。
// - 個人用のプロジェクト (.env.personal.local の VITE_FIREBASE_PROJECT_ID) の鍵であること。
//   ほかの人の記録もある本番のプロジェクトの鍵を、誤って登録しないため
// - 何でもできる Firebase の管理用のサービスアカウント (firebase-adminsdk-...) の鍵ではないこと
// - 家計簿を読めて、アカウントのデータが 1 件だけあること
// - 読むための鍵なら書き込めないこと、書き込むための鍵なら書き込めること。どこにも無い文書を「あれば
//   書き換える」という条件で更新しようとして、断られ方を見る。権限が無ければ 403、あれば文書が無いので
//   404 になる。どちらでも、何も書き換わらない
//
// 鍵は要る項目だけにして、標準入力で wrangler secret put に渡す (画面には出さない)。
// 登録し直すと、それまでの鍵の代わりに新しい鍵を使う。
//
// 引数: wrangler@<版> と reader / writer (package.json の scripts で指定する)、鍵のファイル
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAccessTokenProvider, parseServiceAccount } from '../muse-connector/src/google-auth.js';

const ENV_FILE = '.env.personal.local';
const MODES = {
  reader: { command: 'muse:firestore', secret: 'FIREBASE_SERVICE_ACCOUNT', role: '「Cloud Datastore 閲覧者」' },
  writer: { command: 'muse:firestore-writer', secret: 'FIREBASE_WRITER_SERVICE_ACCOUNT', role: '「Cloud Datastore ユーザー」' },
};

function fail(message) {
  console.error(`\n[Muse] ${message}\n`);
  process.exit(1);
}

const [wrangler, modeName, keyArgument] = process.argv.slice(2);
if (!/^wrangler@\d+\.\d+\.\d+$/.test(wrangler ?? '')) fail('1 つ目の引数に wrangler@<版> を指定してください');
if (!Object.hasOwn(MODES, modeName ?? '')) fail('2 つ目の引数に reader か writer を指定してください');
const isWriter = modeName === 'writer';
const { command, secret: secretName, role: ROLE } = MODES[modeName];
if (!keyArgument) {
  fail(`ダウンロードした鍵のファイルを指定してください。例: npm.cmd run ${command} -- "C:\\Users\\...\\Downloads\\xxxx.json"`);
}
// npm run は package.json のあるフォルダで動くので、相対パスは呼んだときのフォルダから読む
const keyFile = resolve(process.env.INIT_CWD ?? process.cwd(), keyArgument);
process.chdir(fileURLToPath(new URL('..', import.meta.url)));

function readPersonalProjectId() {
  let text;
  try {
    text = readFileSync(ENV_FILE, 'utf8');
  } catch {
    fail(`${ENV_FILE} が見つかりません。個人用のプロジェクトの設定 (README の「個人用の複製」) を先にしてください`);
  }
  const id = /^VITE_FIREBASE_PROJECT_ID=(.*)$/m.exec(text)?.[1].trim().replace(/^["']|["']$/g, '');
  if (!id) fail(`${ENV_FILE} に VITE_FIREBASE_PROJECT_ID がありません`);
  return id;
}

function readKey() {
  let text;
  try {
    text = readFileSync(keyFile, 'utf8');
  } catch {
    fail(`鍵のファイルを読めません: ${keyFile}`);
  }
  try {
    return parseServiceAccount(text);
  } catch {
    fail('指定したファイルは、サービスアカウントの鍵 (JSON) ではありません');
  }
}

async function main() {
  const projectId = readPersonalProjectId();
  const account = readKey();
  if (account.projectId !== projectId) {
    fail(`個人用のプロジェクト (${projectId}) の鍵ではありません (この鍵は ${account.projectId} のもの)。登録しませんでした`);
  }
  if (account.clientEmail.startsWith('firebase-adminsdk-')) {
    fail(`Firebase の管理用のサービスアカウントの鍵です。できることが多すぎるので使えません。${ROLE}のロールだけを付けたサービスアカウントを作り、その鍵を指定してください`);
  }

  const getAccessToken = createAccessTokenProvider(account);
  const documents = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;
  async function call(url, init = {}) {
    const token = await getAccessToken();
    return fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  }

  // 読めて、アカウントのデータが 1 件だけあること
  const users = await call(`${documents}/users?pageSize=2&mask.fieldPaths=createdAt`);
  if (!users.ok) {
    fail(`家計簿を読めませんでした (Google の応答 ${users.status})。サービスアカウントに${ROLE}のロールを付けたか確かめてください。付けてすぐは、使えるようになるまで数分かかることがあります`);
  }
  const page = await users.json();
  const count = page.documents?.length ?? 0;
  if (count === 0) fail('家計簿にアカウントのデータがありません。個人用の家計簿に一度ログインしてください');
  if (count > 1 || page.nextPageToken) fail('家計簿に複数のアカウントのデータがあります。個人用のプロジェクトの鍵か確かめてください');

  // 書き込めるか (どこにも無い文書なので、権限があっても何も書き換わらない)
  const probe = await call(`${documents}/muse-connector-probe/${randomUUID()}?currentDocument.exists=true`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: {} }),
  });
  if (isWriter && probe.status !== 404) {
    fail(`この鍵では、家計簿に書き込めないようです (確かめたときの応答 ${probe.status})。サービスアカウントに${ROLE}のロールを付けたか確かめてください。付けてすぐは、使えるようになるまで数分かかることがあります。登録しませんでした`);
  }
  if (!isWriter && probe.status !== 403) {
    fail(`この鍵では、家計簿に書き込めてしまうようです (確かめたときの応答 ${probe.status})。サービスアカウントのロールを${ROLE}だけにしてください。登録しませんでした`);
  }
  console.log(`[Muse] 鍵を確かめました: 家計簿を読めて、${isWriter ? '書き込める' : '書き込めない'}鍵です。`);

  const secret = JSON.stringify({
    type: 'service_account',
    project_id: account.projectId,
    private_key_id: account.privateKeyId,
    private_key: account.privateKey,
    client_email: account.clientEmail,
  });
  // 値はどれも上で形を確かめている。鍵は標準入力で渡す (コマンドの引数や画面に出さない)
  const result = spawnSync(
    `npx -y ${wrangler} secret put ${secretName} --config muse-connector/wrangler.jsonc`,
    { input: secret, stdio: ['pipe', 'inherit', 'inherit'], shell: true },
  );
  if (result.status !== 0) fail('鍵を Cloudflare に登録できませんでした');

  console.log(`
[Muse] 鍵を Cloudflare に登録しました。${
    isWriter
      ? 'つないだ AI エージェントから、家計簿に記録を追加・訂正できるようになります。\n  前からつないでいる AI エージェントでは、ツールの一覧を読み直す (コネクターをつなぎ直す) 必要があることがあります。'
      : 'これからは Muse に本物の家計簿の記録を返します。'
  }
  ダウンロードした鍵のファイルは、もう要りません。削除してください:
  ${keyFile}
  (鍵をなくしても、Google Cloud で作り直して、もう一度このコマンドで登録できます)
`);
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
