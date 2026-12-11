// Muse 用のサーバー (muse-connector) の合言葉 (MCP_TOKEN) を新しく作り、Cloudflare に登録する。
// npm run muse:token から呼ぶ (先に npm run muse:deploy でサーバーを公開しておく)。
//
// - 合言葉は muse-connector/.muse-token.local に保存する (Git に含まれない)。画面には出さない
// - スマホでも打ち込めるよう、見間違えやすい文字 (0 と o、1 と l と i) を除いた小文字と数字を
//   32 文字 (約 158 ビット) 作り、4 文字ずつ - で区切る
// - 作り直すと、それまでの合言葉は使えなくなる。Muse にも新しい合言葉を登録し直す
//
// 引数: wrangler@<版> (package.json の scripts で指定する)
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const TOKEN_FILE = 'muse-connector/.muse-token.local';
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const LENGTH = 32;

function fail(message) {
  console.error(`\n[Muse] ${message}\n`);
  process.exit(1);
}

const wrangler = process.argv[2];
if (!/^wrangler@\d+\.\d+\.\d+$/.test(wrangler ?? '')) fail('引数に wrangler@<版> を指定してください');

function makeToken() {
  const chars = [];
  while (chars.length < LENGTH) {
    for (const byte of randomBytes(64)) {
      // 31 文字に偏りなく割り振るため、31 の倍数 (248) 未満の値だけを使う
      if (byte < 248 && chars.length < LENGTH) chars.push(ALPHABET[byte % ALPHABET.length]);
    }
  }
  return chars.join('').match(/.{4}/g).join('-');
}

const token = makeToken();

// 合言葉は標準入力で渡す (コマンドの引数や画面に出さない)。値はどれも上で形を確かめている
const result = spawnSync(`npx -y ${wrangler} secret put MCP_TOKEN --config muse-connector/wrangler.jsonc`, {
  input: token,
  stdio: ['pipe', 'inherit', 'inherit'],
  shell: true,
});
if (result.status !== 0) fail('合言葉を Cloudflare に登録できませんでした');

writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600 });
console.log(`
[Muse] 新しい合言葉を Cloudflare に登録し、${TOKEN_FILE} に保存しました。
  Muse には、Muse が出す専用の入力欄でこのファイルの中身を伝えてください (チャットには貼らない)。
  以前の合言葉は、もう使えません。
`);
