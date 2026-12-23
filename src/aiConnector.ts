import type { User } from 'firebase/auth';

/**
 * Claude や Muse などの AI から家計簿を使えるようにするサーバー (muse-connector/src/general/) とのやり取り。
 *
 * サーバーのアドレスはビルド時に VITE_AI_CONNECTOR_URL で渡す。渡さなければ「AI 連携」はどこにも出さず、
 * 通信も許可しない (vite.config.ts の CSP)。個人用のプロジェクトには専用のサーバーがあるので渡さない。
 */
const SERVER_URL = import.meta.env.VITE_AI_CONNECTOR_URL?.replace(/\/+$/, '');

export const isAiConnectorAvailable = Boolean(SERVER_URL);

/** AI に登録してもらうアドレス */
export const MCP_URL = `${SERVER_URL}/mcp`;

export interface AiConnection {
  id: string;
  name: string;
  /** 記録の追加・訂正もできるか */
  canWrite: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

async function request(user: User, method: string, path: string, body?: object) {
  const idToken = await user.getIdToken();
  let response: Response;
  try {
    response = await fetch(`${SERVER_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${idToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('AI 連携のサーバーに接続できません。オンラインになってからもう一度お試しください。');
  }
  if (response.status === 204) return undefined;
  const result = await response.json().catch(() => undefined);
  if (!response.ok || !result) {
    throw new Error(result?.error ?? 'AI 連携のサーバーでエラーが起きました。時間をおいてからもう一度お試しください。');
  }
  return result;
}

export async function listAiConnections(user: User): Promise<AiConnection[]> {
  return (await request(user, 'GET', '/connections')).connections;
}

/**
 * つながりを作り、AI に登録する合言葉を受け取る。合言葉を見られるのはこのときだけ。
 *
 * サーバーは管理者の鍵を持たず、本人としてログインし直すためのリフレッシュトークンを預かって、本人の権限で
 * 家計簿を読み書きする (預かったものは、合言葉が無いと元に戻せない形で保存される)。
 */
export function createAiConnection(
  user: User,
  options: { name: string; canWrite: boolean },
): Promise<{ token: string; connection: AiConnection }> {
  return request(user, 'POST', '/connections', { ...options, refreshToken: user.refreshToken });
}

export async function removeAiConnection(user: User, id: string): Promise<void> {
  await request(user, 'DELETE', `/connections/${id}`);
}

/** アカウントを消す前に、サーバーに保存したものをすべて消す */
export async function removeAllAiConnections(user: User): Promise<void> {
  if (isAiConnectorAvailable) await request(user, 'DELETE', '/connections');
}
