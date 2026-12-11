// AI エージェント (Muse など) が家計簿を読むための MCP サーバー (Cloudflare Workers)。
//
// - 受け付けるのは /mcp だけ。Authorization: Bearer <MCP_TOKEN> が一致しないと何も答えない
// - MCP_TOKEN は npm run muse:token で登録する (手元で動かすときは .dev.vars に書く)。
//   登録し忘れたまま公開しても誰でも読める状態にはならないよう、そのときはすべて断る
// - ツールは読むだけで、記録を追加・変更・削除するものはない (tools.js)
// - 読む記録は、FIREBASE_SERVICE_ACCOUNT (読むだけのサービスアカウントの鍵。npm run muse:firestore で
//   登録する) があれば個人用の家計簿 (firestore.js)、無ければ試験用の架空のデータ (sample-data.js)
import { createFirestoreSource } from './firestore.js';
import { handleMcpPost } from './mcp.js';
import { createSampleSource } from './sample-data.js';
import { createTools } from './tools.js';

/** 推測されにくい長さ。npm run muse:token で作る合言葉は 39 文字 */
const MIN_TOKEN_LENGTH = 32;

function createServer(serviceAccountJson) {
  const source = serviceAccountJson ? createFirestoreSource(serviceAccountJson) : createSampleSource();
  return {
    info: { name: 'kakeibo', title: '家計簿', version: '0.2.0' },
    instructions: [
      '家計簿の記録を読むためのツールです。',
      '- 金額はすべて円です。月は YYYY-MM の形で、省略すると日本時間の今月です。',
      '- 収支の合計とカテゴリ別の内訳は get_month_summary、個々の記録は list_transactions、月ごとの推移は get_monthly_trend で調べられます。',
      '- 月の集計は記録の日付で行います。クレジットカードの請求の月とは違うことがあります。',
      '- 読むだけで、記録を追加・変更・削除することはできません。',
      ...(source.note ? [`- ${source.note}`] : []),
    ].join('\n'),
    tools: createTools(source),
  };
}

// 同じ isolate に続けて来た要求では、Google のアクセストークンやカテゴリの名前を使い回せるよう、
// サーバーを作り直さない (鍵が登録し直されたときだけ作り直す)
let cached;

function getServer(env) {
  const key = typeof env.FIREBASE_SERVICE_ACCOUNT === 'string' ? env.FIREBASE_SERVICE_ACCOUNT.trim() : '';
  if (cached?.key !== key) cached = { key, server: createServer(key) };
  return cached.server;
}

/** 長さや中身の違いで比べる時間が変わらないよう、ハッシュにしてから全体を比べる */
async function equalsInConstantTime(a, b) {
  const encoder = new TextEncoder();
  const [x, y] = await Promise.all(
    [a, b].map(async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))),
  );
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function isAuthorized(request, token) {
  const match = /^Bearer +(\S+)\s*$/i.exec(request.headers.get('Authorization') ?? '');
  return match !== null && equalsInConstantTime(match[1], token);
}

export default {
  /**
   * @param {Request} request
   * @param {{ MCP_TOKEN?: string, FIREBASE_SERVICE_ACCOUNT?: string }} env
   */
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/mcp') return new Response('Not Found', { status: 404 });

    const token = env.MCP_TOKEN;
    if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH) {
      return new Response('Service Unavailable', { status: 503 });
    }
    if (!(await isAuthorized(request, token))) {
      return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
    }
    // サーバーから通知を送る GET の待ち受けは使わない (MCP の決まりでは 405 で断ればよい)
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    }
    return handleMcpPost(request, getServer(env));
  },
};
