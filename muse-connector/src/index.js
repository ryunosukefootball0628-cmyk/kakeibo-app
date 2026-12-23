// AI エージェント (Muse など) が個人用の家計簿を読み書きするための MCP サーバー (Cloudflare Workers)。
// だれでも使える一般用のサーバーは general/ にあり、別の Worker として公開する。
//
// - 受け付けるのは /mcp だけ。Authorization: Bearer <MCP_TOKEN> が一致しないと何も答えない
// - MCP_TOKEN は npm run muse:token で登録する (手元で動かすときは .dev.vars に書く)。
//   登録し忘れたまま公開しても誰でも読める状態にはならないよう、そのときはすべて断る
// - 読む記録は、FIREBASE_SERVICE_ACCOUNT (読むだけのサービスアカウントの鍵。npm run muse:firestore で
//   登録する) があれば個人用の家計簿 (firestore.js)、無ければ試験用の架空のデータ (sample-data.js)
// - 記録を追加・訂正するツールは、FIREBASE_WRITER_SERVICE_ACCOUNT (書き込み用のサービスアカウントの鍵。
//   npm run muse:firestore-writer で登録する) があるときだけ出す。無ければ、読むだけのサーバーになる。
//   記録を削除するツールは無い (tools.js)
import { bearerToken, equalsInConstantTime } from './auth.js';
import { createFirestoreSource } from './firestore.js';
import { handleMcpPost } from './mcp.js';
import { createSampleSource } from './sample-data.js';
import { createServer } from './server.js';

/** 推測されにくい長さ。npm run muse:token で作る合言葉は 39 文字 */
const MIN_TOKEN_LENGTH = 32;

/** 書き込み用の鍵だけがあっても使わない (架空のデータを読みながら、本物に書き込むことになるため) */
const createSource = (readerKey, writerKey) =>
  readerKey ? createFirestoreSource(readerKey, { writerKey }) : createSampleSource();

// 同じ isolate に続けて来た要求では、Google のアクセストークンやカテゴリの名前を使い回せるよう、
// サーバーを作り直さない (鍵が登録し直されたときだけ作り直す)
let cached;

const readSecret = (value) => (typeof value === 'string' ? value.trim() : '');

function getServer(env) {
  const readerKey = readSecret(env.FIREBASE_SERVICE_ACCOUNT);
  const writerKey = readSecret(env.FIREBASE_WRITER_SERVICE_ACCOUNT);
  if (cached?.readerKey !== readerKey || cached?.writerKey !== writerKey) {
    cached = { readerKey, writerKey, server: createServer(createSource(readerKey, writerKey)) };
  }
  return cached.server;
}

async function isAuthorized(request, token) {
  const given = bearerToken(request);
  return given !== undefined && equalsInConstantTime(given, token);
}

export default {
  /**
   * @param {Request} request
   * @param {{ MCP_TOKEN?: string, FIREBASE_SERVICE_ACCOUNT?: string, FIREBASE_WRITER_SERVICE_ACCOUNT?: string }} env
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
