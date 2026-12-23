// 一般用のサーバーの合言葉 (Bearer トークン) と、それを鍵にした暗号化。
//
// 合言葉は、作ったときに利用者へ 1 度だけ見せ、サーバーには残さない。残すのは次の 2 つだけなので、
// データベースの中身が漏れても、合言葉も、利用者としてログインするための情報も取り出せない。
// - 合言葉のハッシュ (SHA-256)。合言葉は約 158 ビットの乱数なので、総当たりでは元に戻せない
// - 合言葉から作った鍵で暗号化した、Firebase のリフレッシュトークン

// スマホでも打ち込めるよう、見間違えやすい文字 (0 と o、1 と l と i) を除く (scripts/muse-token.mjs と同じ)
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const GROUPS = 8;
const PREFIX = 'kakeibo';
const TOKEN = new RegExp(`^${PREFIX}(-[${ALPHABET}]{4}){${GROUPS}}$`);

const KEY_INFO = 'kakeibo connector refresh token v1';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function createToken() {
  const chars = [];
  while (chars.length < GROUPS * 4) {
    for (const byte of crypto.getRandomValues(new Uint8Array(64))) {
      // 31 文字に偏りなく割り振るため、31 の倍数 (248) 未満の値だけを使う
      if (byte < 248 && chars.length < GROUPS * 4) chars.push(ALPHABET[byte % ALPHABET.length]);
    }
  }
  return [PREFIX, ...chars.join('').match(/.{4}/g)].join('-');
}

/** 合言葉の形をしているか。でたらめな要求で、データベースを読まないようにする */
export const isToken = (value) => typeof value === 'string' && TOKEN.test(value);

export async function hashToken(token) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function deriveKey(token, salt) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(token), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(KEY_INFO) },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * 合言葉から作った鍵で暗号化する。
 * @param {string} context つながりの持ち主など。同じ context でないと元に戻せないので、別の行に移しても使えない
 */
export async function seal(token, context, text) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
    await deriveKey(token, salt),
    encoder.encode(text),
  );
  return [salt, iv, new Uint8Array(encrypted)].map(toBase64).join('.');
}

/** seal したものを元に戻す。合言葉か context が違えば例外になる */
export async function unseal(token, context, sealed) {
  const [salt, iv, encrypted] = sealed.split('.').map(fromBase64);
  const text = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
    await deriveKey(token, salt),
    encrypted,
  );
  return decoder.decode(text);
}
