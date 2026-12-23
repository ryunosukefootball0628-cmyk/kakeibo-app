// サービスアカウントの鍵で Google の API を呼ぶためのアクセストークンを得る (OAuth 2.0 の JWT ベアラー)。
// 鍵は Cloudflare の secret に登録する (scripts/muse-firestore.mjs)。読むための鍵は FIREBASE_SERVICE_ACCOUNT、
// 書き込むための鍵は FIREBASE_WRITER_SERVICE_ACCOUNT で、エラーにはどちらの設定かを添える。
import { ToolError } from './mcp.js';

// 鍵の JSON にある token_uri は使わない (書き換えられた鍵で、署名を別の宛先へ送らないため)
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** Firestore を使うのに要る範囲。実際に何ができるかは、サービスアカウントのロールで決まる */
export const DATASTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const DEFAULT_SETTING = 'FIREBASE_SERVICE_ACCOUNT';
const LIFETIME_SECONDS = 3600;
const REFRESH_MARGIN_MS = 60 * 1000;

const encoder = new TextEncoder();

function base64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const base64urlJson = (value) => base64url(encoder.encode(JSON.stringify(value)));

function pemToBytes(pem) {
  const binary = atob(pem.replace(/-----(BEGIN|END) PRIVATE KEY-----|\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** サービスアカウントの鍵 (ダウンロードした JSON の文字列) を読む */
export function parseServiceAccount(json, setting = DEFAULT_SETTING) {
  let key;
  try {
    key = JSON.parse(String(json).replace(/^﻿/, ''));
  } catch {
    throw new ToolError(`サーバーの設定 ${setting} が JSON として読めません`);
  }
  const valid =
    key?.type === 'service_account' &&
    typeof key.project_id === 'string' &&
    /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(key.project_id) &&
    typeof key.client_email === 'string' &&
    typeof key.private_key === 'string' &&
    key.private_key.includes('PRIVATE KEY');
  if (!valid) throw new ToolError(`サーバーの設定 ${setting} がサービスアカウントの鍵ではありません`);
  return {
    projectId: key.project_id,
    clientEmail: key.client_email,
    privateKey: key.private_key,
    privateKeyId: typeof key.private_key_id === 'string' ? key.private_key_id : undefined,
  };
}

/**
 * アクセストークンを返す関数を作る。トークンは期限の 1 分前まで使い回す。
 * @param {{ clientEmail: string, privateKey: string, privateKeyId?: string }} account
 * @param {{ fetch?: typeof fetch, now?: () => Date, scope?: string, setting?: string }} [options]
 */
export function createAccessTokenProvider(
  account,
  {
    fetch = (...args) => globalThis.fetch(...args),
    now = () => new Date(),
    scope = DATASTORE_SCOPE,
    setting = DEFAULT_SETTING,
  } = {},
) {
  let cached;
  let signingKey;

  return async function getAccessToken() {
    const nowMs = now().getTime();
    if (cached && cached.expiresAt - REFRESH_MARGIN_MS > nowMs) return cached.token;

    try {
      signingKey ??= await crypto.subtle.importKey(
        'pkcs8',
        pemToBytes(account.privateKey),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    } catch {
      throw new ToolError(`サーバーの設定 ${setting} の秘密鍵を読めません`);
    }

    const iat = Math.floor(nowMs / 1000);
    const header = { alg: 'RS256', typ: 'JWT', ...(account.privateKeyId ? { kid: account.privateKeyId } : {}) };
    const claims = { iss: account.clientEmail, scope, aud: TOKEN_URL, iat, exp: iat + LIFETIME_SECONDS };
    const unsigned = `${base64urlJson(header)}.${base64urlJson(claims)}`;
    const signature = new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKey, encoder.encode(unsigned)),
    );

    let response;
    try {
      response = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: `${unsigned}.${base64url(signature)}`,
        }).toString(),
      });
    } catch {
      throw new ToolError('Google に接続できませんでした。しばらくしてからもう一度試してください');
    }
    // 応答の本文はそのまま見せない (鍵の情報が入ることがあるため)
    if (!response.ok) {
      throw new ToolError(
        `Google のアクセストークンを得られませんでした (応答 ${response.status})。サービスアカウントの鍵が削除・無効にされていないか確かめてください`,
      );
    }
    const body = await response.json();
    if (typeof body.access_token !== 'string') throw new ToolError('Google のアクセストークンを得られませんでした');
    const expiresIn = Number(body.expires_in) > 0 ? Number(body.expires_in) : LIFETIME_SECONDS;
    cached = { token: body.access_token, expiresAt: nowMs + expiresIn * 1000 };
    return cached.token;
  };
}
