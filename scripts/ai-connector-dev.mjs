// 一般用の AI 連携のサーバー (muse-connector/src/general/) を手元で動かす。npm run ai:dev から呼ぶ。
// npm run emulators と npm run dev:emulator も一緒に動かすと、アプリの「AI 連携」画面から試せる。
//
// - データベース (D1) は手元のファイルに作る。Cloudflare にはつながらない
// - 家計簿とログインは、実在しないプロジェクト (demo-kakeibo) のエミュレーターだけを使う
//
// 引数: wrangler@<版> (package.json の scripts で指定する)
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const wrangler = process.argv[2];
if (!/^wrangler@\d+\.\d+\.\d+$/.test(wrangler ?? '')) {
  console.error('引数に wrangler@<版> を指定してください');
  process.exit(1);
}

const CONFIG = '--config muse-connector/wrangler.general.jsonc';
const VARS = {
  FIREBASE_PROJECT_ID: 'demo-kakeibo',
  FIREBASE_API_KEY: 'demo-api-key',
  APP_ORIGINS: 'http://localhost:5173',
  USE_EMULATORS: 'true',
};
const vars = Object.entries(VARS).map(([key, value]) => `--var ${key}:${value}`).join(' ');

for (const command of [`d1 migrations apply DB --local ${CONFIG}`, `dev --local --port 8788 ${CONFIG} ${vars}`]) {
  const { status } = spawnSync(`npx -y ${wrangler} ${command}`, {
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, CI: 'true' }, // 確認の質問を出さない
  });
  if (status !== 0) process.exit(status ?? 1);
}
