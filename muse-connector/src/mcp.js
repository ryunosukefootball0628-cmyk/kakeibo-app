// AI エージェント (Muse など) が家計簿を読み書きするための MCP サーバーのうち、やり取りの決まりごとの部分。
// MCP の Streamable HTTP のうち、POST された JSON-RPC に 1 回の JSON で答える形だけを扱う。
// どのツールも 1 回の応答で終わるので、セッション・サーバーからの通知・途中経過の送信は使わない。
// 仕様: https://modelcontextprotocol.io/specification

/** 答えられる MCP の版 (新しい順)。相手が知らない版を求めたら、いちばん新しい版で答える */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** 1 回のリクエストの上限 (文字数)。ツールの呼び出しはどれも数百文字に収まる */
const MAX_BODY_LENGTH = 64 * 1024;

/** AI にそのまま見せてよいエラー。JSON-RPC のエラーではなく、ツールの結果 (isError) として返す */
export class ToolError extends Error {}

/** ツールの使い方の誤り */
export class ToolInputError extends ToolError {}

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * POST /mcp に答える。
 * @param {Request} request
 * @param {{ info: object, instructions: string, tools: Array<object> }} server tools は tools.js の形
 */
export async function handleMcpPost(request, server) {
  let body;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_LENGTH) return json(rpcError(null, -32600, 'Request too large'), 413);
    body = JSON.parse(text);
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), 400);
  }

  // 古い版 (2025-03-26) の、複数のメッセージをまとめて送る形にも答える
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  if (messages.length === 0) return json(rpcError(null, -32600, 'Invalid Request'), 400);

  const responses = [];
  for (const message of messages) {
    const response = await handleMessage(message, server);
    if (response) responses.push(response);
  }
  // 通知 (notifications/initialized など) だけのときは、受け取ったことだけを返す
  if (responses.length === 0) return new Response(null, { status: 202 });
  return json(batch ? responses : responses[0]);
}

async function handleMessage(message, server) {
  if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const hasId = Object.hasOwn(message, 'id');
  if (typeof message.method !== 'string') {
    // こちらから要求を送ることはないので、相手からの返事 (result / error) は読み捨てる
    if (hasId && ('result' in message || 'error' in message)) return null;
    return rpcError(null, -32600, 'Invalid Request');
  }
  if (!hasId) return null;

  const { id } = message;
  if (typeof id !== 'string' && typeof id !== 'number') {
    return rpcError(null, -32600, 'Invalid Request');
  }
  try {
    return rpcResult(id, await dispatch(message.method, message.params, server));
  } catch (e) {
    if (e instanceof RpcError) return rpcError(id, e.code, e.message);
    // 記録の中身がログに残らないよう、エラーの種類だけを出す
    console.error('MCP request failed:', e instanceof Error ? e.name : typeof e);
    return rpcError(id, -32603, 'Internal error');
  }
}

async function dispatch(method, params, server) {
  switch (method) {
    case 'initialize': {
      const requested = isPlainObject(params) ? params.protocolVersion : undefined;
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: server.info,
        instructions: server.instructions,
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return {
        tools: server.tools.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations,
        })),
      };
    case 'tools/call':
      return callTool(params, server);
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

async function callTool(params, server) {
  if (!isPlainObject(params) || typeof params.name !== 'string') {
    throw new RpcError(-32602, 'Invalid params');
  }
  const tool = server.tools.find((candidate) => candidate.name === params.name);
  if (!tool) throw new RpcError(-32602, `Unknown tool: ${params.name}`);
  const args = params.arguments ?? {};
  if (!isPlainObject(args)) throw new RpcError(-32602, 'arguments must be an object');

  try {
    const output = await tool.run(args);
    return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
  } catch (e) {
    // 使い方の誤りや設定の不足は、AI が読んで直したり伝えたりできるよう、ツールの結果として返す
    if (e instanceof ToolError) return { content: [{ type: 'text', text: e.message }], isError: true };
    throw e;
  }
}
