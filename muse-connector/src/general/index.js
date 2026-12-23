// だれでも使える一般用の MCP サーバー (Cloudflare Workers)。AI エージェント (Claude・Muse など) から、
// アプリの利用者がそれぞれ自分の家計簿を読み書きできるようにする。
//
// - /connections: アプリの「AI 連携」画面が使う。本人の ID トークンで、つながりを作る・一覧を見る・解除する
// - /mcp: AI エージェントが使う。つながりを作ったときに受け取った合言葉を Authorization: Bearer で渡す
//
// ほかの人の記録を守るための決まり:
// - サービスアカウントの鍵のような、だれの記録でも読める権限を、このサーバーに持たせない。家計簿は
//   つないだ本人の ID トークンで読み書きし、firestore.rules で本人の記録だけに限る (firebase-auth.js)
// - 合言葉と、本人としてログインするためのリフレッシュトークンは、そのままでは保存しない (tokens.js)
// - 個人用のサーバー (../index.js) とは別の Worker にして、設定も secret も共有しない
import { bearerToken } from '../auth.js';
import { handleMcpPost } from '../mcp.js';
import { createServer } from '../server.js';
import { createConnectionStore } from './connections.js';
import { createFirebaseAuth, SignInError } from './firebase-auth.js';
import { createMeter, MAX_CONNECTIONS, usageDay } from './limits.js';
import { isToken } from './tokens.js';
import { createUserSource } from './user-source.js';

const MAX_BODY_LENGTH = 16 * 1024;
const MAX_NAME_LENGTH = 50;
/** ID トークンなどをメモリに置いておくつながりの数 */
const MAX_SESSIONS = 200;

/** アプリの画面にそのまま見せるエラー */
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readConfig(env) {
  const projectId = env.FIREBASE_PROJECT_ID;
  const apiKey = env.FIREBASE_API_KEY?.trim();
  const appOrigins = String(env.APP_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
  if (!projectId || !apiKey || appOrigins.length === 0 || !env.DB) return undefined;
  return {
    projectId,
    apiKey,
    appOrigins,
    // 実在しないプロジェクト (demo- で始まる) のときだけエミュレーターを使う。エミュレーターのログインは
    // だれにでもなりすませるので、公開したサーバーに設定を付け間違えても効かないようにする
    emulators: env.USE_EMULATORS === 'true' && projectId.startsWith('demo-'),
  };
}

const text = (body, status, headers) => new Response(body, { status, headers });

// ---------- AI エージェントとのやり取り ----------

async function handleMcp(request, { config, store, firebaseAuth, sessions, fetch, now }) {
  const token = bearerToken(request);
  const day = usageDay(now());
  const connection = isToken(token) ? await store.findByToken(token, day) : undefined;
  if (!connection) return text('Unauthorized', 401, { 'WWW-Authenticate': 'Bearer' });
  // サーバーから通知を送る GET の待ち受けは使わない (MCP の決まりでは 405 で断ればよい)
  if (request.method !== 'POST') return text('Method Not Allowed', 405, { Allow: 'POST' });

  const meter = createMeter(connection.usage);
  const source = createUserSource({
    connection,
    token,
    session: sessions.get(connection.id),
    config,
    store,
    firebaseAuth,
    meter,
    fetch,
    now,
  });
  try {
    return await handleMcpPost(request, createServer(source, { now }));
  } finally {
    // 家計簿への書き込みが済んだあとに失敗しても、AI に「失敗した」と伝えて二重に記録させない
    await store.recordUse(connection, day, meter.used).catch((e) => {
      console.error('Recording usage failed:', e instanceof Error ? e.name : typeof e);
    });
  }
}

// ---------- アプリの「AI 連携」画面とのやり取り ----------

async function readBody(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_LENGTH) throw new HttpError(413, '送られた内容が大きすぎます。');
  try {
    const body = JSON.parse(raw);
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) return body;
  } catch {
    // 下でまとめて断る
  }
  throw new HttpError(400, '送られた内容を読めませんでした。');
}

async function createConnection(request, uid, { store, firebaseAuth }) {
  const body = await readBody(request);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH) {
    throw new HttpError(400, `名前は 1〜${MAX_NAME_LENGTH} 文字で入力してください。`);
  }
  if (typeof body.canWrite !== 'boolean' || typeof body.refreshToken !== 'string' || !body.refreshToken) {
    throw new HttpError(400, '送られた内容が正しくありません。');
  }
  // 使えるリフレッシュトークンか、画面でログインしている本人のものかを、保存する前に確かめる
  const owner = await firebaseAuth.refresh(body.refreshToken);
  if (owner.uid !== uid) throw new SignInError('rejected', 'different account');
  const created = await store.create({ uid, name, canWrite: body.canWrite, refreshToken: owner.refreshToken });
  if (!created) {
    throw new HttpError(409, `つなげるのは ${MAX_CONNECTIONS} 件までです。使っていないものを解除してから、もう一度お試しください。`);
  }
  return Response.json(created, { status: 201 });
}

async function routeConnections(request, pathname, context) {
  const { store, firebaseAuth } = context;
  const idToken = bearerToken(request);
  if (!idToken) throw new SignInError('rejected', 'no token');
  const uid = await firebaseAuth.verifyIdToken(idToken);

  if (pathname === '/connections') {
    if (request.method === 'GET') return Response.json({ connections: await store.list(uid) });
    if (request.method === 'POST') return createConnection(request, uid, context);
    if (request.method === 'DELETE') {
      await store.removeAll(uid);
      return new Response(null, { status: 204 });
    }
  } else if (request.method === 'DELETE') {
    const id = pathname.slice('/connections/'.length);
    if (!(await store.remove(uid, id))) throw new HttpError(404, 'そのつながりは、もう解除されています。');
    return new Response(null, { status: 204 });
  }
  throw new HttpError(405, 'この操作はできません。');
}

const SIGN_IN_RESPONSES = {
  rejected: [401, 'ログインを確かめられませんでした。ログアウトしてログインし直してから、もう一度お試しください。'],
  disabled: [403, 'このアカウントは、今は使えません。'],
  unavailable: [503, 'ログインを確かめられませんでした。時間をおいてからもう一度お試しください。'],
};

async function handleConnections(request, pathname, context) {
  // ブラウザからは、アプリの画面だけが呼べるようにする
  const origin = request.headers.get('Origin');
  if (!context.config.appOrigins.includes(origin)) return text('Forbidden', 403);

  let response;
  if (request.method === 'OPTIONS') {
    response = new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Methods': 'GET, POST, DELETE',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '86400',
      },
    });
  } else {
    try {
      response = await routeConnections(request, pathname, context);
    } catch (e) {
      let [status, message] = [500, 'AI 連携のサーバーでエラーが起きました。時間をおいてからもう一度お試しください。'];
      if (e instanceof HttpError) [status, message] = [e.status, e.message];
      else if (e instanceof SignInError) [status, message] = SIGN_IN_RESPONSES[e.reason];
      else console.error('Connection request failed:', e instanceof Error ? e.name : typeof e);
      response = Response.json({ error: message }, { status });
    }
  }
  response.headers.set('Access-Control-Allow-Origin', origin);
  response.headers.set('Vary', 'Origin');
  // 合言葉の入った応答を、途中に残さない
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

// ---------- 入り口 ----------

/** 同じ isolate に続けて来た要求で、ID トークンとカテゴリなどの名前を使い回すための置き場所 */
function createSessions() {
  const sessions = new Map();
  return {
    get(id) {
      const session = sessions.get(id) ?? { cache: {} };
      // 使った順に並べ、多くなりすぎたら、長く使っていないものから捨てる
      sessions.delete(id);
      sessions.set(id, session);
      if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      return session;
    },
  };
}

/** @param {{ fetch?: typeof fetch, now?: () => Date }} [options] テストで差し替えるもの */
export function createWorker({ fetch = (...args) => globalThis.fetch(...args), now = () => new Date() } = {}) {
  const sessions = createSessions();
  return {
    /**
     * @param {Request} request
     * @param {{ DB: D1Database, FIREBASE_PROJECT_ID: string, FIREBASE_API_KEY: string, APP_ORIGINS: string, USE_EMULATORS?: string }} env
     */
    async fetch(request, env) {
      const { pathname } = new URL(request.url);
      const handler =
        pathname === '/mcp'
          ? handleMcp
          : pathname === '/connections' || /^\/connections\/[0-9a-f-]{36}$/.test(pathname)
            ? (req, context) => handleConnections(req, pathname, context)
            : undefined;
      if (!handler) return text('Not Found', 404);

      const config = readConfig(env);
      if (!config) return text('Service Unavailable', 503);
      const context = {
        config,
        store: createConnectionStore(env.DB, { now }),
        firebaseAuth: createFirebaseAuth({ ...config, appOrigin: config.appOrigins[0], fetch }),
        sessions,
        fetch,
        now,
      };
      try {
        return await handler(request, context);
      } catch (e) {
        console.error('Request failed:', e instanceof Error ? e.name : typeof e);
        return text('Service Unavailable', 503);
      }
    },
  };
}

export default createWorker();
