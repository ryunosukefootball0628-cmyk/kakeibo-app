// 個人用の Firebase プロジェクトへ公開する。npm run deploy:personal (公開まで) と
// npm run build:personal (準備だけ) から呼ぶ。
//
// - 設定は .env.personal.local から読む (Git に含まれない。書き方は .env.personal.example)
// - .personal/ に、個人用の firebase.json・.firebaserc・firestore.rules と、ビルドしたアプリを作る
// - 公開先は --project で個人用のプロジェクトを必ず指定する。firebase use で選んだプロジェクトは
//   このリポジトリのフォルダに結び付いて保存され、.personal/ の中で実行してもそちらが使われる
//   (本番の kakeibo-app-ea14f へ公開しかけたことがある)
// - 配信の設定 (ヘッダーなど) は firebase.json の 1 つ目のサイトのものを使い回す
// - ルールは firestore.rules に「決めたアカウントだけ」の条件を足したもの (scripts/personal-rules.mjs)
// - 本番と同じプロジェクト・サイトや、本番の設定が混じったビルドは公開しない
//
// 引数: --deploy firebase-tools@<版> を付けると、準備のあと公開する。版は package.json の scripts で
// 指定する (ほかの scripts や .github/workflows/deploy.yml とそろえるため)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidEmail, ownerOnlyRules } from './personal-rules.mjs';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const ENV_FILE = '.env.personal.local';
const OUT = '.personal';

function fail(message) {
  console.error(`\n[個人用] ${message}\n`);
  process.exit(1);
}

/** KEY=VALUE の行だけを読む (# で始まる行や空行は飛ばす) */
function readEnvFile(path) {
  const env = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

const deployArg = process.argv.indexOf('--deploy');
const firebaseTools = deployArg >= 0 ? process.argv[deployArg + 1] : undefined;
if (deployArg >= 0 && !/^firebase-tools@\d+\.\d+\.\d+$/.test(firebaseTools ?? '')) {
  fail('--deploy のあとに firebase-tools@<版> を指定してください');
}

if (!existsSync(ENV_FILE)) {
  fail(`${ENV_FILE} がありません。.env.personal.example を ${ENV_FILE} という名前でコピーし、値を書いてください`);
}
const env = readEnvFile(ENV_FILE);

const REQUIRED = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_APP_ID',
  'PERSONAL_OWNER_EMAIL',
];
const missing = REQUIRED.filter((key) => !env[key]);
if (missing.length > 0) fail(`${ENV_FILE} に値がありません: ${missing.join(', ')}`);

const projectId = env.VITE_FIREBASE_PROJECT_ID;
const authDomain = env.VITE_FIREBASE_AUTH_DOMAIN;
const email = env.PERSONAL_OWNER_EMAIL;

if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
  fail(`VITE_FIREBASE_PROJECT_ID の形式が正しくありません: ${projectId}`);
}
// ログインの中継ページと同じドメインで配信しないとスマホでログインに失敗するため (src/main.tsx)、
// 認証ドメインのサイトへ公開する
const site = authDomain.match(/^([a-z0-9-]+)\.(firebaseapp\.com|web\.app)$/)?.[1];
if (!site) {
  fail(`VITE_FIREBASE_AUTH_DOMAIN は <サイト名>.firebaseapp.com の形で書いてください: ${authDomain}`);
}
if (!isValidEmail(email)) fail(`PERSONAL_OWNER_EMAIL の形式が正しくありません: ${email}`);

// 本番と取り違えていないか
const mainProject = JSON.parse(readFileSync('.firebaserc', 'utf8')).projects?.default;
const firebaseJson = JSON.parse(readFileSync('firebase.json', 'utf8'));
const mainHosting = [firebaseJson.hosting].flat();
if (projectId === mainProject) {
  fail(`本番と同じプロジェクト (${mainProject}) が書かれています。個人用のプロジェクト ID を書いてください`);
}
if (mainHosting.some((hosting) => hosting.site === site)) {
  fail(`本番と同じサイト (${site}) が書かれています。個人用のプロジェクトの認証ドメインを書いてください`);
}
const mainApiKey = existsSync('.env.local') ? readEnvFile('.env.local').VITE_FIREBASE_API_KEY : undefined;
if (mainApiKey && env.VITE_FIREBASE_API_KEY === mainApiKey) {
  fail('本番と同じ API キーが書かれています。個人用のプロジェクトの apiKey を書いてください');
}

// 個人用の Firebase の設定
mkdirSync(OUT, { recursive: true });
writeFileSync(
  join(OUT, '.firebaserc'),
  `${JSON.stringify({ projects: { default: projectId } }, null, 2)}\n`,
);
const { site: _mainSite, ...hostingConfig } = mainHosting[0];
writeFileSync(
  join(OUT, 'firebase.json'),
  `${JSON.stringify(
    {
      firestore: { rules: 'firestore.rules' },
      hosting: { ...hostingConfig, site, public: 'dist' },
    },
    null,
    2,
  )}\n`,
);
try {
  writeFileSync(join(OUT, 'firestore.rules'), ownerOnlyRules(readFileSync(firebaseJson.firestore.rules, 'utf8'), email));
} catch (e) {
  fail(e.message);
}

// ビルド。すでにある環境変数は .env.local より優先されるので、本番の設定は混じらない
const buildEnv = {
  ...process.env,
  VITE_FIREBASE_API_KEY: env.VITE_FIREBASE_API_KEY,
  VITE_FIREBASE_AUTH_DOMAIN: authDomain,
  VITE_FIREBASE_PROJECT_ID: projectId,
  VITE_FIREBASE_APP_ID: env.VITE_FIREBASE_APP_ID,
};
delete buildEnv.VITE_FIREBASE_EMULATORS;
// 一般用の AI 連携のサーバーは本番のプロジェクト専用。消すと .env.local の値が読まれるので、空にして止める
buildEnv.VITE_AI_CONNECTOR_URL = '';

function run(label, args) {
  console.log(`\n[個人用] ${label}`);
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', env: buildEnv });
  if (result.status !== 0) fail(`${label}に失敗しました`);
}

run('型チェック', ['node_modules/typescript/bin/tsc', '--noEmit']);
run('ビルド', ['node_modules/vite/bin/vite.js', 'build', '--outDir', `${OUT}/dist`, '--emptyOutDir']);

// できたものに個人用の設定が入り、本番の設定が入っていないことを確かめる
const assetsDir = join(OUT, 'dist', 'assets');
const scripts = readdirSync(assetsDir)
  .filter((name) => name.endsWith('.js'))
  .map((name) => readFileSync(join(assetsDir, name), 'utf8'))
  .join('\n');
const html = readFileSync(join(OUT, 'dist', 'index.html'), 'utf8');
if (!scripts.includes(projectId) || !scripts.includes(env.VITE_FIREBASE_API_KEY)) {
  fail('ビルドしたアプリに個人用の設定が見つかりません');
}
if (mainProject && scripts.includes(mainProject)) {
  fail(`ビルドしたアプリに本番のプロジェクト (${mainProject}) が含まれています`);
}
if (mainApiKey && scripts.includes(mainApiKey)) fail('ビルドしたアプリに本番の API キーが含まれています');
if (!html.includes(`frame-src https://${authDomain};`)) {
  fail('ビルドしたアプリの Content Security Policy に個人用の認証ドメインが入っていません');
}

console.log(`
[個人用] 準備ができました
  プロジェクト    : ${projectId}
  アドレス        : https://${authDomain}/
  使えるアカウント: ${email}
`);

if (!firebaseTools) process.exit(0);

// 値はどれも上で形式を確かめているので、そのままコマンドに渡せる (Windows の npx は shell 経由で呼ぶ)
console.log(`[個人用] ${projectId} へ公開します`);
const deploy = spawnSync(
  `npx -y ${firebaseTools} deploy --only hosting,firestore:rules --project ${projectId} --non-interactive`,
  { cwd: OUT, stdio: 'inherit', shell: true },
);
if (deploy.status !== 0) fail('公開に失敗しました');
console.log(`\n[個人用] 公開しました: https://${authDomain}/\n`);
