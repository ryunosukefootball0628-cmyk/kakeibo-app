// Authorization ヘッダーで受け取るトークンを扱う (個人用・一般用のサーバーで共通)

const encoder = new TextEncoder();

/** Authorization: Bearer <トークン> のトークン。無い・形が違うときは undefined */
export function bearerToken(request) {
  return /^Bearer +(\S+)\s*$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
}

/** 長さや中身の違いで比べる時間が変わらないよう、ハッシュにしてから全体を比べる */
export async function equalsInConstantTime(a, b) {
  const [x, y] = await Promise.all(
    [a, b].map(async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))),
  );
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}
